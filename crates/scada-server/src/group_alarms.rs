use crate::{
    alarms::Trace,
    api::ApiError,
    auth::User,
    engineering::{alarm_plans, group_holds},
    runtime::ProjectRuntime,
};
use axum::{
    Extension, Json,
    extract::Query,
    response::{IntoResponse, Response},
};
use chrono::{DateTime, Duration, Utc};
use futures_util::TryStreamExt;
use scada_core::{AlarmEvent, AlarmSeverity, AlarmSuppression, ScadaError};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    sync::Arc,
};

fn bad(s: &str) -> ApiError {
    ApiError(ScadaError::Validation(s.into()))
}
#[derive(Deserialize)]
#[serde(
    rename_all = "camelCase",
    tag = "action",
    rename_all_fields = "camelCase"
)]
pub enum Operation {
    Suppress {
        group_id: String,
        reason: String,
        duration_secs: i64,
    },
    Release {
        group_id: String,
    },
}

pub async fn suppress(
    Extension(rt): Extension<Arc<ProjectRuntime>>,
    Extension(user): Extension<User>,
    Json(req): Json<Operation>,
) -> Result<Response, ApiError> {
    let state = rt.lock().await?;
    let mut project = rt.storage.get_project(rt.id).await?;
    let mut holds = group_holds(&project.settings);
    let now = Utc::now();
    let (id, action, item) = match req {
        Operation::Suppress {
            group_id,
            reason,
            duration_secs,
        } => {
            if !(1..=86400).contains(&duration_secs)
                || !(1..=500).contains(&reason.trim().chars().count())
            {
                return Err(bad("请填写 1–500 字抑制原因，时长为 1–86400 秒"));
            }
            if holds.contains_key(&group_id) {
                return Err(bad("报警组已被抑制，请先解除"));
            }
            let item = AlarmSuppression {
                operator: user.name,
                reason: reason.trim().to_owned(),
                started_at: now,
                until: now + Duration::seconds(duration_secs),
            };
            holds.insert(group_id.clone(), item.clone());
            (group_id, "suppress", item)
        }
        Operation::Release { group_id } => {
            let item = holds
                .remove(&group_id)
                .ok_or_else(|| bad("本组没有生效的整组抑制"))?;
            (group_id, "release", item)
        }
    };
    project.settings["alarmGroupHolds"] = json!(holds);
    let plans = alarm_plans(&project.settings, &state.config)?;
    let tags = &plans.get(&id).ok_or_else(|| bad("报警组不存在"))?.tags;
    if tags.is_empty() && action == "suppress" {
        return Err(bad("空组不能抑制"));
    }
    let count = rt
        .alarms
        .list_rules()
        .iter()
        .filter(|r| r.enabled && tags.contains(&r.tag_id))
        .count();
    let fields = json!({"groupId":id,"operation":action,"suppression":item,"affectedRules":count,"memberCount":tags.len()});
    project.updated_at = now;
    rt.storage.save_project(project).await?;
    rt.alarms.set_groups(plans);
    rt.notify();
    rt.flush_alarms().await?;
    let mut res = Json(fields.clone()).into_response();
    res.extensions_mut().insert(Trace(fields));
    Ok(res)
}

pub async fn storms(
    Extension(rt): Extension<Arc<ProjectRuntime>>,
) -> Json<BTreeMap<String, DateTime<Utc>>> {
    Json(rt.alarms.storms())
}

#[derive(Deserialize)]
pub struct Range {
    hours: Option<i64>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Metrics {
    total: usize,
    active: usize,
    unacked: usize,
    critical: usize,
    peak: usize,
    storm_starts: usize,
    bins: [usize; 24],
    #[serde(skip)]
    window: VecDeque<i64>,
    #[serde(skip)]
    frequency: HashMap<String, usize>,
    top: Vec<(String, usize)>,
}
impl Metrics {
    fn add(&mut self, event: &AlarmEvent, bin: usize, secs: i64, storm: bool) {
        self.total += 1;
        self.bins[bin] += 1;
        self.active += usize::from(event.cleared_at.is_none());
        self.unacked += usize::from(event.acked_at.is_none());
        self.critical += usize::from(event.severity == AlarmSeverity::Critical);
        self.storm_starts += usize::from(storm);
        *self.frequency.entry(event.rule_id.clone()).or_default() += 1;
        // The storage stream is newest first. Keep the open right boundary out of this window.
        let ts = event.triggered_at.timestamp_micros();
        while self
            .window
            .front()
            .is_some_and(|end| *end - ts >= secs * 1_000_000)
        {
            self.window.pop_front();
        }
        self.window.push_back(ts);
        self.peak = self.peak.max(self.window.len());
    }
    fn finish(&mut self) {
        self.top = self.frequency.drain().collect();
        self.top
            .sort_unstable_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
        self.top.truncate(10);
    }
}

pub async fn analysis(
    Extension(rt): Extension<Arc<ProjectRuntime>>,
    Query(q): Query<Range>,
) -> Result<Json<Value>, ApiError> {
    let hours = q.hours.unwrap_or(24);
    if !(1..=744).contains(&hours) {
        return Err(bad("分析区间须为 1–744 小时"));
    }
    let plans = {
        let state = rt.state.read().await;
        let project = rt.storage.get_project(rt.id).await?;
        alarm_plans(&project.settings, &state.config)?
    };
    let mut index: HashMap<&str, Vec<&str>> = HashMap::new();
    let mut groups = BTreeMap::new();
    for (id, p) in &plans {
        groups.insert(id.as_str(), Metrics::default());
        for tag in &p.tags {
            index.entry(tag).or_default().push(id);
        }
    }
    let mut all = Metrics::default();
    let end = Utc::now();
    let start = end - Duration::hours(hours);
    rt.flush_alarms().await?;
    let mut rows = rt.storage.alarm_history(rt.id, start, end);
    while let Some(e) = rows.try_next().await? {
        let bin =
            (((e.triggered_at - start).num_seconds().max(0) / (hours * 150)) as usize).min(23);
        let starts = e
            .detail
            .group_notice
            .as_ref()
            .map(|n| n.storm_starts.as_slice())
            .unwrap_or_default();
        all.add(&e, bin, 60, !starts.is_empty());
        for &id in index.get(e.tag_id.as_str()).into_iter().flatten() {
            groups.get_mut(id).unwrap().add(
                &e,
                bin,
                plans[id].policy.window_secs,
                starts.iter().any(|x| x == id),
            );
        }
    }
    all.finish();
    for group in groups.values_mut() {
        group.finish();
    }
    Ok(Json(
        json!({"start":start,"end":end,"groups":groups,"all":all,"storms":rt.alarms.storms()}),
    ))
}
