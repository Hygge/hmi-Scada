use crate::{
    api::{ApiError, owner},
    auth::User,
    runtime::ProjectRuntime,
};
use axum::{
    Extension, Json,
    extract::{Path, Query},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use chrono::{DateTime, Duration, Utc};
use futures_util::TryStreamExt;
use scada_core::{
    AckAlarmRequest, AlarmCondition, AlarmEvent, AlarmRule, AlarmSeverity, AlarmState,
    AlarmSuppression, ScadaError,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc};
use uuid::Uuid;

type Runtime = Arc<ProjectRuntime>;
type Reply = Result<Response, ApiError>;
#[derive(Clone)]
pub(crate) struct Trace(pub Value);

fn trace(data: impl IntoResponse, fields: Value) -> Response {
    let mut response = data.into_response();
    response.extensions_mut().insert(Trace(fields));
    response
}
fn invalid(message: &str) -> ApiError {
    ApiError(ScadaError::Validation(message.into()))
}
fn rule(rt: &Runtime, id: &str) -> Result<AlarmRule, ApiError> {
    rt.alarms
        .rule(id)
        .ok_or_else(|| ApiError(ScadaError::NotFound(format!("alarm rule {id}"))))
}

async fn install(rt: &Runtime, rule: AlarmRule) -> Result<AlarmRule, ApiError> {
    let saved = rt.storage.save_alarm_rule(rule).await?;
    rt.alarms.upsert_rule(saved.clone());
    rt.alarms.refresh_rule(&saved, &rt.db);
    rt.notify();
    rt.flush_alarms().await?;
    Ok(saved)
}

pub(crate) fn valid_bit(kind: scada_core::TagDataType, index: Option<u8>, modbus: bool) -> bool {
    use scada_core::TagDataType::*;
    let width = match kind {
        Int16 | Uint16 => 16,
        Int if modbus => 16,
        Int | Int32 | Uint32 => 32,
        Int64 | Uint64 => 64,
        _ => 0,
    };
    index.is_some_and(|i| i < width)
}

pub(crate) fn validate_rule(
    next: &mut AlarmRule,
    config: &crate::runtime::Config,
) -> Result<(), ApiError> {
    if next.id.trim().is_empty()
        || next.id.contains('/')
        || next.name.trim().is_empty()
        || !config.tags.contains_key(&next.tag_id)
    {
        return Err(invalid("请填写报警 ID、名称并选择本工程的有效测点"));
    }
    if !(0..=86400).contains(&next.delay_secs) || !next.deadband.is_finite() || next.deadband < 0.0
    {
        return Err(invalid("触发延时须在 0–86400 秒内，恢复死区须非负"));
    }
    use scada_core::TagDataType as Kind;
    let numeric = |k| !matches!(k, Kind::Bool | Kind::String | Kind::Datetime | Kind::Struct);
    let source = &config.tags[&next.tag_id];
    if let Some(id) = &next.logic.inhibit_tag_id {
        if id == &next.tag_id
            || !config
                .tags
                .get(id)
                .is_some_and(|t| t.data_type == Kind::Bool)
        {
            return Err(invalid("抑制变量须选用本工程的另一个布尔变量"));
        }
    }
    if next.condition != AlarmCondition::Bit && next.logic.bit_index.is_some() {
        return Err(invalid("仅位报警可以配置位号"));
    }
    if let Some(id) = &next.logic.threshold_tag_id {
        if matches!(
            next.condition,
            AlarmCondition::CommBad | AlarmCondition::EqBool | AlarmCondition::Bit
        ) || !numeric(source.data_type)
            || id == &next.tag_id
            || !config.tags.get(id).is_some_and(|t| numeric(t.data_type))
        {
            return Err(invalid(
                "动态阈值须为本工程的另一个数值变量，且仅适用于数值报警",
            ));
        }
        next.threshold = None;
        return Ok(());
    }
    match next.condition {
        AlarmCondition::Bit => {
            let modbus = config
                .devices
                .get(&source.device_id)
                .is_some_and(|d| scada_driver::is_modbus(&d.driver_type));
            let s7_limit = config
                .devices
                .get(&source.device_id)
                .filter(|d| d.driver_type == "siemens_s7")
                .and_then(|_| scada_driver::s7::integer_bits(source));
            if !valid_bit(source.data_type, next.logic.bit_index, modbus)
                || s7_limit
                    .zip(next.logic.bit_index)
                    .is_some_and(|(width, bit)| bit >= width)
                || !matches!(next.threshold, Some(0.0 | 1.0))
            {
                return Err(invalid(
                    "位报警须选择整型变量，位号从 0 开始且不可超出字长，目标位值为 0 或 1",
                ));
            }
            next.deadband = 0.;
        }
        AlarmCondition::CommBad => {
            next.threshold = None;
            next.deadband = 0.;
        }
        AlarmCondition::EqBool => {
            if source.data_type != Kind::Bool || !matches!(next.threshold, Some(0.0 | 1.0)) {
                return Err(invalid("开关量阈值应为 0 或 1"));
            }
            next.deadband = 0.;
        }
        _ if !numeric(source.data_type) => return Err(invalid("数值报警须选择数值变量")),
        c if c.is_rate() && next.threshold.is_none_or(|v| v <= next.deadband) => {
            return Err(invalid("变化率阈值必须为正且大于恢复死区"));
        }
        _ if !next.threshold.is_some_and(|v| {
            v.is_finite() && (v + next.deadband).is_finite() && (v - next.deadband).is_finite()
        }) =>
        {
            return Err(invalid("需要有效数值阈值及恢复死区"));
        }
        _ => {}
    }
    Ok(())
}

pub async fn save_rule(
    Extension(ctx): Extension<crate::packages::BackupContext>,
    Extension(rt): Extension<Runtime>,
    Json(mut next): Json<AlarmRule>,
) -> Reply {
    let mut state = rt.lock().await?;
    owner(&rt, next.project_id)?;
    next.project_id = Some(rt.id);
    validate_rule(&mut next, &state.config)?;
    rt.backup(&mut state, &ctx).await?;
    let before = rule(&rt, &next.id).ok();
    // Suppression can only be created through the dedicated, attributed operation.
    next.suppression = before
        .as_ref()
        .filter(|old| old.tag_id == next.tag_id && next.enabled)
        .and_then(|old| old.suppression.clone())
        .filter(|s| s.until > Utc::now());
    let saved = install(&rt, next).await?;
    let fields = json!({"ruleId":saved.id,"tagId":saved.tag_id,"before":before,"after":saved});
    Ok(trace((StatusCode::CREATED, Json(saved)), fields))
}

pub async fn delete_rule(
    Extension(ctx): Extension<crate::packages::BackupContext>,
    Extension(rt): Extension<Runtime>,
    Path(id): Path<String>,
) -> Reply {
    let mut state = rt.lock().await?;
    let old = rule(&rt, &id)?;
    if state.scripts.iter().any(|s| s.needs_rule(&id)) {
        return Err(invalid("报警规则仍有自动任务订阅，请先停用相关脚本"));
    }
    rt.backup(&mut state, &ctx).await?;
    rt.storage.delete_alarm_rule(rt.id, &id).await?;
    rt.alarms.remove_rule(&id);
    rt.notify();
    rt.flush_alarms().await?;
    Ok(trace(
        StatusCode::NO_CONTENT,
        json!({"ruleId":id,"tagId":old.tag_id,"before":old}),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Suppress {
    duration_secs: i64,
    reason: String,
}

pub async fn suppress(
    Extension(rt): Extension<Runtime>,
    Extension(user): Extension<User>,
    Path(id): Path<String>,
    Json(body): Json<Suppress>,
) -> Reply {
    let _guard = rt.lock().await?;
    let mut next = rule(&rt, &id)?;
    let now = Utc::now();
    if !next.enabled || next.suppression.as_ref().is_some_and(|s| s.until > now) {
        return Err(invalid("仅能抑制已启用且未处于抑制期的规则"));
    }
    let reason = body.reason.trim();
    if !(1..=86400).contains(&body.duration_secs)
        || reason.is_empty()
        || reason.chars().count() > 500
    {
        return Err(invalid("抑制须填写 1–500 字原因，时长为 1–86400 秒"));
    }
    next.suppression = Some(AlarmSuppression {
        operator: user.name,
        reason: reason.to_owned(),
        started_at: now,
        until: now + Duration::seconds(body.duration_secs),
    });
    let saved = install(&rt, next).await?;
    let fields = json!({"ruleId":id,"tagId":saved.tag_id,"suppression":saved.suppression});
    Ok(trace(Json(saved), fields))
}

pub async fn release(Extension(rt): Extension<Runtime>, Path(id): Path<String>) -> Reply {
    let _guard = rt.lock().await?;
    let mut next = rule(&rt, &id)?;
    let previous = next
        .suppression
        .take()
        .filter(|s| s.until > Utc::now())
        .ok_or_else(|| invalid("规则当前未被抑制"))?;
    let saved = install(&rt, next).await?;
    let fields = json!({"ruleId":id,"tagId":saved.tag_id,"suppression":previous});
    Ok(trace(Json(saved), fields))
}

pub async fn ack(
    Extension(rt): Extension<Runtime>,
    Extension(user): Extension<User>,
    Path(id): Path<Uuid>,
    Query(source): Query<crate::accounts::screens::Source>,
    body: Option<Json<AckAlarmRequest>>,
) -> Reply {
    let _guard = rt.lock().await?;
    user.check_source(&rt, &source, None).await?;
    let note = body
        .and_then(|Json(b)| b.note)
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    if note.as_ref().is_some_and(|s| s.chars().count() > 500) {
        return Err(invalid("确认说明不能超过 500 字"));
    }
    let event = rt.alarms.acknowledge_with_note(id, &user.name, note)?;
    rt.flush_alarms().await?;
    let fields = json!({"source":source,"ruleId":event.rule_id,"tagId":event.tag_id,"state":event.state,"acknowledgedBy":event.acked_by,"acknowledgedAt":event.acked_at,"note":event.detail.ack_note});
    Ok(trace(Json(event), fields))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryQuery {
    start: Option<DateTime<Utc>>,
    end: Option<DateTime<Utc>>,
    severity: Option<AlarmSeverity>,
    state: Option<AlarmState>,
    group_id: Option<String>,
    tag_id: Option<String>,
    rule_id: Option<String>,
    keyword: Option<String>,
    page: Option<usize>,
    page_size: Option<usize>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct Statistics {
    total: usize,
    active: usize,
    unacked: usize,
    severity: HashMap<&'static str, usize>,
    states: HashMap<&'static str, usize>,
    avg_ack_secs: Option<f64>,
    avg_duration_secs: Option<f64>,
    top_rules: Vec<(String, usize)>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct History {
    page: usize,
    page_size: usize,
    events: Vec<AlarmEvent>,
    stats: Statistics,
}

pub async fn history(
    Extension(rt): Extension<Runtime>,
    Query(q): Query<HistoryQuery>,
) -> Result<Json<History>, ApiError> {
    let end = q.end.unwrap_or_else(Utc::now);
    let start = q.start.unwrap_or_else(|| {
        end.checked_sub_signed(Duration::days(7))
            .unwrap_or(DateTime::<Utc>::MIN_UTC)
    });
    let page = q.page.unwrap_or(1);
    let size = q.page_size.unwrap_or(50);
    if start > end
        || page == 0
        || !(1..=200).contains(&size)
        || start.timestamp_nanos_opt().is_none()
        || end.timestamp_nanos_opt().is_none()
    {
        return Err(invalid("请检查时间范围及分页参数，每页 1–200 条"));
    }
    let members = if let Some(group) = q.group_id.as_deref() {
        let state = rt.state.read().await;
        let project = rt.storage.get_project(rt.id).await?;
        Some(crate::engineering::alarm_tags(
            &project.settings,
            &state.config,
            Some(group),
        )?)
    } else {
        None
    };
    let offset = (page - 1).saturating_mul(size);
    let key = q.keyword.unwrap_or_default().trim().to_lowercase();
    rt.flush_alarms().await?;
    let mut rows = rt.storage.alarm_history(rt.id, start, end);
    let mut events = Vec::new();
    let mut stats = Statistics::default();
    let mut by_rule = HashMap::new();
    let (mut ack_ms, mut duration_ms) = (0_f64, 0_f64);
    let (mut ack_count, mut recovered) = (0usize, 0usize);
    while let Some(event) = rows.try_next().await? {
        if members
            .as_ref()
            .is_some_and(|tags| !tags.contains(&event.tag_id))
            || q.severity.is_some_and(|s| event.severity != s)
            || q.state.is_some_and(|s| event.state != s)
            || q.rule_id.as_ref().is_some_and(|id| id != &event.rule_id)
            || q.tag_id.as_ref().is_some_and(|id| id != &event.tag_id)
        {
            continue;
        }
        if !key.is_empty()
            && ![
                event.rule_id.as_str(),
                &event.rule_name,
                &event.tag_id,
                &event.message,
                event.acked_by.as_deref().unwrap_or(""),
                &event.id.to_string(),
            ]
            .iter()
            .any(|s| s.to_lowercase().contains(&key))
        {
            continue;
        }
        *by_rule.entry(event.rule_id.clone()).or_insert(0usize) += 1;
        *stats.severity.entry(event.severity.as_str()).or_default() += 1;
        *stats.states.entry(event.state.as_str()).or_default() += 1;
        if let Some(ack) = event.acked_at {
            ack_ms += (ack - event.triggered_at).num_milliseconds().max(0) as f64;
            ack_count += 1;
        } else {
            stats.unacked += 1
        }
        if let Some(clear) = event.cleared_at {
            duration_ms += (clear - event.triggered_at).num_milliseconds().max(0) as f64;
            recovered += 1;
        } else {
            stats.active += 1
        }
        if stats.total >= offset && events.len() < size {
            events.push(event)
        }
        stats.total += 1;
    }
    if ack_count > 0 {
        stats.avg_ack_secs = Some(ack_ms / 1000. / ack_count as f64)
    }
    if recovered > 0 {
        stats.avg_duration_secs = Some(duration_ms / 1000. / recovered as f64)
    }
    stats.top_rules = by_rule.into_iter().collect();
    stats
        .top_rules
        .sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    stats.top_rules.truncate(5);
    Ok(Json(History {
        page,
        page_size: size,
        events,
        stats,
    }))
}
