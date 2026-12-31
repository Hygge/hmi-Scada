mod engine;
mod scheduler;

use crate::{
    accounts::{Accounts, Role, User},
    api::ApiError,
    runtime::{Config, ProjectRuntime, RunState},
};
use axum::{
    Extension, Json,
    response::{IntoResponse, Response},
};
use chrono::{DateTime, Utc};
use scada_core::{AuditLogEntry, ScadaError, TagValue};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Trigger {
    #[default]
    Manual,
    Start,
    Stop,
    Interval,
    Change,
    Recipe,
    Alarm,
}

fn interval() -> u64 {
    1000
}
#[derive(Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Script {
    id: String,
    name: String,
    code: String,
    #[serde(default)]
    owner: String,
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    trigger: Trigger,
    #[serde(default = "interval")]
    interval_ms: u64,
    #[serde(default = "interval")]
    timeout_ms: u64,
    #[serde(default)]
    tag_id: String,
    #[serde(default)]
    rule_id: String,
    #[serde(default)]
    recipe_id: String,
    #[serde(default)]
    alarm_state: String,
    read_tags: Option<HashSet<String>>,
    #[serde(default)]
    write_tags: HashSet<String>,
}

fn invalid(s: impl Into<String>) -> ScadaError {
    ScadaError::Validation(s.into())
}
impl Script {
    pub(crate) fn consumes(&self, id: &str) -> bool {
        self.active() && (self.tag_id == id || self.can_read(id))
    }
    fn can_read(&self, id: &str) -> bool {
        self.read_tags.as_ref().is_none_or(|set| set.contains(id))
    }
    pub(crate) fn needs_rule(&self, rule: &str) -> bool {
        self.active() && self.trigger == Trigger::Alarm && self.rule_id == rule
    }
    pub(crate) fn active(&self) -> bool {
        self.enabled && self.trigger != Trigger::Manual
    }
    pub(crate) fn validate(&self, cfg: &Config, automatic: bool) -> Result<(), ScadaError> {
        if self.id.trim().is_empty()
            || self.id.len() > 128
            || self.name.trim().is_empty()
            || self.name.len() > 256
            || self.code.len() > 65536
        {
            return Err(invalid("脚本 ID、名称无效或源码超过 64 KiB"));
        }
        if !(20..=5000).contains(&self.timeout_ms) {
            return Err(invalid("脚本超时范围为 20–5000 ms"));
        }
        if automatic {
            match self.trigger {
                Trigger::Interval if !(100..=86_400_000).contains(&self.interval_ms) => {
                    return Err(invalid("周期范围为 100–86400000 ms"));
                }
                Trigger::Change
                    if !cfg.tags.contains_key(&self.tag_id) || !self.can_read(&self.tag_id) =>
                {
                    return Err(invalid("变化触发变量不存在或未授权读取"));
                }
                Trigger::Alarm
                    if !matches!(
                        self.alarm_state.as_str(),
                        "" | "active_unacked"
                            | "active_acked"
                            | "cleared_unacked"
                            | "cleared_acked"
                    ) =>
                {
                    return Err(invalid("报警触发状态无效"));
                }
                _ => {}
            }
        }
        for id in self.read_tags.iter().flatten() {
            if !cfg.tags.contains_key(id) {
                return Err(invalid(format!("读取变量 [{id}] 不存在")));
            }
        }
        for id in &self.write_tags {
            if cfg
                .tags
                .get(id)
                .is_none_or(|t| !t.writable || matches!(t.scope.as_str(), "system" | "calculated"))
            {
                return Err(invalid(format!("变量 [{id}] 不存在或只读")));
            }
        }
        Ok(())
    }
}

pub fn parse(settings: &Value, cfg: &Config) -> Result<Vec<Script>, ScadaError> {
    if settings["scripts"].is_null() {
        return Ok(vec![]);
    }
    let scripts: Vec<Script> = serde_json::from_value(settings["scripts"].clone())
        .map_err(|e| invalid(format!("脚本配置错误：{e}")))?;
    if scripts.len() > 128 {
        return Err(invalid("每个工程最多配置 128 个脚本"));
    }
    let mut ids = HashSet::new();
    for s in &scripts {
        if !ids.insert(&s.id) {
            return Err(invalid("脚本 ID 重复"));
        }
        if s.active() {
            s.validate(cfg, true)?;
            engine::syntax(&s.code).map_err(|e| invalid(format!("{}：{e}", s.name)))?;
        } else if s.code.len() > 65536 {
            return Err(invalid("脚本源码超过 64 KiB"));
        }
    }
    for phase in [Trigger::Start, Trigger::Stop] {
        if scripts
            .iter()
            .filter(|s| s.active() && s.trigger == phase)
            .map(|s| s.timeout_ms)
            .sum::<u64>()
            > 10_000
        {
            return Err(invalid("启动或停止阶段的任务超时总和不能超过 10 秒"));
        }
    }
    Ok(scripts)
}

// A package cannot delegate another project's autonomous write authority.
pub fn disarm(settings: &mut Value) {
    if let Some(list) = settings.get_mut("scripts").and_then(Value::as_array_mut) {
        for row in list {
            if let Some(obj) = row.as_object_mut() {
                obj.remove("owner");
                obj.remove("enabled");
            }
        }
    }
}

pub fn authorize(
    settings: &mut Value,
    state: &RunState,
    rt: &ProjectRuntime,
    user: &User,
) -> Result<(), ScadaError> {
    let scripts = parse(settings, &state.config)?;
    for (i, s) in scripts.iter().enumerate() {
        if state.scripts.iter().any(|old| old == s) {
            continue;
        }
        if s.active() {
            if s.write_tags.iter().any(|id| !user.can_write(rt.id, id)) {
                return Err(ScadaError::Forbidden(
                    "不能授予脚本超出本人范围的写入权限".into(),
                ));
            }
            if s.trigger == Trigger::Alarm
                && !s.rule_id.is_empty()
                && rt
                    .alarms
                    .rule(&s.rule_id)
                    .is_none_or(|r| !s.can_read(&r.tag_id))
            {
                return Err(invalid("报警规则不存在或对应变量未授权读取"));
            }
            settings["scripts"][i]["owner"] = json!(user.name);
        } else {
            settings["scripts"][i]
                .as_object_mut()
                .unwrap()
                .remove("owner");
        }
    }
    Ok(())
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    script_id: String,
    name: String,
    operator: String,
    trigger: String,
    ts: DateTime<Utc>,
    elapsed_ms: u64,
    success: bool,
    error: Option<String>,
    lines: Vec<String>,
    writes: Vec<(String, TagValue)>,
    applied: usize,
}
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Stats {
    runs: u64,
    failures: u64,
    skipped: u64,
    running: u32,
    last_at: Option<DateTime<Utc>>,
    last_ms: u64,
    last_error: Option<String>,
}
#[derive(Default)]
struct Monitor {
    stats: HashMap<String, Stats>,
    logs: VecDeque<Record>,
    lagged: u64,
}
pub struct Engine {
    accounts: Arc<Accounts>,
    monitor: Mutex<Monitor>,
    manual: tokio::sync::Mutex<()>,
}
impl Engine {
    pub fn new(accounts: Arc<Accounts>) -> Self {
        Self {
            accounts,
            monitor: Default::default(),
            manual: Default::default(),
        }
    }
    fn principal(&self, name: &str, id: uuid::Uuid) -> Result<User, String> {
        self.accounts
            .by_name(name)
            .filter(|u| u.role == Role::Admin && u.permits(id))
            .ok_or_else(|| "脚本授权账号不可用或已失去工程管理权限".into())
    }
    fn record(&self, r: &Record, automatic: bool) {
        let mut m = self.monitor.lock().unwrap();
        if automatic {
            let s = m.stats.entry(r.script_id.clone()).or_default();
            s.running = s.running.saturating_sub(1);
            s.runs += 1;
            s.failures += u64::from(!r.success);
            s.last_at = Some(r.ts);
            s.last_ms = r.elapsed_ms;
            s.last_error = r.error.clone();
        }
        if m.logs.len() >= 200 {
            m.logs.pop_back();
        }
        m.logs.push_front(r.clone());
    }
}

impl ProjectRuntime {
    async fn execute_script(
        self: &Arc<Self>,
        state: &RunState,
        s: &Script,
        event: Value,
        actor: Option<&User>,
        dry: bool,
    ) -> Record {
        let auto = actor.is_none();
        let operator = actor
            .map(|u| u.name.clone())
            .unwrap_or_else(|| s.owner.clone());
        let start = Instant::now();
        let until = start + Duration::from_millis(s.timeout_ms);
        let mut r = Record {
            script_id: s.id.clone(),
            name: s.name.clone(),
            operator: operator.clone(),
            trigger: event["type"].as_str().unwrap_or_default().to_owned(),
            ts: Utc::now(),
            elapsed_ms: 0,
            success: false,
            error: None,
            lines: vec![],
            writes: vec![],
            applied: 0,
        };
        if dry {
            r.trigger = "debug".into();
        }
        if auto {
            self.automation
                .monitor
                .lock()
                .unwrap()
                .stats
                .entry(s.id.clone())
                .or_default()
                .running += 1;
        }
        let work = async {
            let user = self.automation.principal(&operator, self.id)?;
            if actor.is_some_and(|a| a.revision != user.revision) {
                return Err("账号授权已变更".to_owned());
            }
            let revision = user.revision;
            let output = engine::evaluate(self.clone(), s.clone(), user, event, until).await?;
            r.lines = output.lines;
            r.writes = output.writes;
            if let Some(err) = output.error {
                return Err(err);
            }
            if !dry {
                self.commit_writes(state, &mut r, revision, until).await?;
            }
            Ok(())
        }
        .await;
        r.elapsed_ms = start.elapsed().as_millis() as u64;
        r.success = work.is_ok();
        r.error = work.err();
        self.automation.record(&r, auto);
        r
    }

    async fn commit_writes(
        &self,
        state: &RunState,
        run: &mut Record,
        revision: uuid::Uuid,
        until: Instant,
    ) -> Result<(), String> {
        for (id, value) in &run.writes {
            let current = self.automation.principal(&run.operator, self.id)?;
            if current.revision != revision || !current.can_write(self.id, id) {
                return Err("执行期间写入授权已变更".into());
            }
            if Instant::now() >= until {
                return Err(engine::TIMEOUT.into());
            }
            let result = tokio::time::timeout(
                until.saturating_duration_since(Instant::now()),
                self.write_locked(state, id, value.clone()),
            )
            .await
            .map_err(|_| "写入超时，设备结果未知".to_owned())
            .and_then(|res| res.map_err(|e| e.to_string()));
            if result.is_ok() {
                run.applied += 1;
            }
            let audit = AuditLogEntry {
                operator: run.operator.clone(),
                action: "script_write".into(),
                target: id.clone(),
                payload: json!({
                    "projectId": self.id, "scriptId": run.script_id,
                    "trigger": run.trigger, "tagId": id, "value": value
                }),
                success: result.is_ok(),
                message: result.clone().err().unwrap_or_else(|| "OK".into()),
            };
            // A submitted command must still be audited if the deadline expires.
            let storage = self.storage.clone();
            let audit_task = tokio::spawn(async move { storage.record_audit(audit).await });
            tokio::time::timeout(until.saturating_duration_since(Instant::now()), audit_task)
                .await
                .map_err(|_| "脚本超时，已下发操作的审计仍在保存")?
                .map_err(|_| "写入审计任务异常")?
                .map_err(|e| format!("保存写入审计失败：{e}"))?;
            result?;
        }
        Ok(())
    }
}

pub async fn status(
    Extension(rt): Extension<Arc<ProjectRuntime>>,
    Extension(user): Extension<User>,
) -> Result<Json<Value>, ApiError> {
    if user.role != Role::Admin {
        return Err(ScadaError::Forbidden("仅工程管理员可查看脚本日志".into()).into());
    }
    let state = rt.state.read().await;
    let m = rt.automation.monitor.lock().unwrap();
    let tasks: Vec<_> = state
        .scripts
        .iter()
        .map(|s| {
            json!({
                "id":s.id,"name":s.name,"owner":s.owner,"trigger":s.trigger,
                "enabled":s.active(),"stats":m.stats.get(&s.id)
            })
        })
        .collect();
    Ok(Json(
        json!({"running":state.running,"scheduled":state.scheduler.as_ref().is_some_and(|t|!t.is_finished()),"tasks":tasks,"logs":m.logs,"lagged":m.lagged}),
    ))
}

#[derive(Deserialize)]
pub struct Manual {
    #[serde(flatten)]
    script: Script,
    sample: Option<Value>,
}
pub async fn manual(
    Extension(rt): Extension<Arc<ProjectRuntime>>,
    Extension(user): Extension<User>,
    uri: axum::http::Uri,
    Json(Manual { script, sample }): Json<Manual>,
) -> Result<Response, ApiError> {
    let dry = uri.path().ends_with("/debug");
    let _slot = rt
        .automation
        .manual
        .try_lock()
        .map_err(|_| invalid("当前工程已有手动任务执行中"))?;
    let state = rt.state.read().await;
    if state.deleted || (!dry && !state.running) {
        return Err(invalid("请先启动工程，或使用只读调试").into());
    }
    script.validate(&state.config, false)?;
    let event = match (dry, sample) {
        (true, Some(e)) if e.is_object() && e.to_string().len() <= 16384 => e,
        (true, Some(_)) => return Err(invalid("调试事件需要 16 KiB 以内的 JSON 对象").into()),
        (true, None) => json!({"type":"debug"}),
        (false, _) => json!({"type":"manual"}),
    };
    let r = rt
        .execute_script(&state, &script, event, Some(&user), dry)
        .await;
    let trace = crate::alarms::Trace(
        json!({"scriptId":r.script_id,"elapsedMs":r.elapsed_ms,"applied":r.applied,"executionSuccess":r.success}),
    );
    let mut response = Json(r).into_response();
    response.extensions_mut().insert(trace);
    Ok(response)
}
