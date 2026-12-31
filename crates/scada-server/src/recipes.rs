//! Versioned recipes. Only a saved snapshot can be applied, never client-supplied writes.
use crate::{
    accounts::{Accounts, User},
    alarms::Trace,
    api::ApiError,
    runtime::{Config, ProjectRuntime, RunState},
};
use axum::{
    Extension, Json,
    extract::Path,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use chrono::{DateTime, Utc};
use scada_core::{
    AuditLogEntry, ScadaError, TagDataType as Kind, TagDefinition, TagQuality, TagValue,
};
use scada_rtdb::RealTimeDb;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::broadcast;
use uuid::Uuid;

type Result<T> = std::result::Result<T, ScadaError>;
fn invalid(msg: impl Into<String>) -> ScadaError {
    ScadaError::Validation(msg.into())
}
fn timeout() -> u64 {
    3000
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Recipe {
    id: String,
    name: String,
    params: Vec<Param>,
    #[serde(default)]
    template: bool,
    #[serde(default = "timeout")]
    timeout_ms: u64,
    #[serde(default)]
    retries: u8,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Param {
    tag_id: String,
    value: Value,
    #[serde(default)]
    group: String,
    #[serde(default)]
    tolerance: f64,
    #[serde(default)]
    readback_tag_id: String,
    min: Option<f64>,
    max: Option<f64>,
}
impl Param {
    fn feedback(&self) -> &str {
        if self.readback_tag_id.is_empty() {
            &self.tag_id
        } else {
            &self.readback_tag_id
        }
    }
}

// Preserve strings (including leading zeroes) and parse wide integer text without a float round-trip.
fn convert(tag: &TagDefinition, value: &Value) -> Result<TagValue> {
    let bad = || invalid(format!("[{}] 设定值与类型或范围不符", tag.id));
    let raw = value
        .as_str()
        .map(str::to_string)
        .unwrap_or_else(|| value.to_string());
    let text = raw.trim();
    let parsed = match tag.data_type {
        _ if tag.scale().is_some() => TagValue::Float(text.parse().map_err(|_| bad())?),
        Kind::Bool => match text {
            "true" => TagValue::Bool(true),
            "false" => TagValue::Bool(false),
            _ => return Err(bad()),
        },
        Kind::String | Kind::Datetime => TagValue::String(value.as_str().ok_or_else(bad)?.into()),
        Kind::Int64 => TagValue::String(text.parse::<i64>().map_err(|_| bad())?.to_string()),
        Kind::Uint64 => TagValue::String(text.parse::<u64>().map_err(|_| bad())?.to_string()),
        Kind::Float | Kind::Float32 | Kind::Float64 => {
            TagValue::Float(text.parse().map_err(|_| bad())?)
        }
        _ => TagValue::Int(text.parse().map_err(|_| bad())?),
    };
    RealTimeDb::validate_write(tag, &parsed).map_err(|_| bad())?;
    Ok(RealTimeDb::normalize_local(tag, parsed))
}

fn check(recipe: &Recipe, cfg: &Config) -> Result<Vec<TagValue>> {
    if recipe.id.trim().is_empty()
        || recipe.id.len() > 128
        || recipe.name.trim().is_empty()
        || recipe.name.len() > 256
        || recipe.params.len() > 128
        || !(100..=30000).contains(&recipe.timeout_ms)
        || recipe.retries > 3
    {
        return Err(invalid(
            "请检查配方名称、参数数量（最多 128）、回读超时（100–30000 ms）及重试次数（0–3）",
        ));
    }
    let mut seen = HashSet::new();
    let mut feedback = HashSet::new();
    let mut values = vec![];
    for p in &recipe.params {
        let id = &p.tag_id;
        if !seen.insert(id) || !feedback.insert(p.feedback()) {
            return Err(invalid(format!("配方内重复写入或回读 [{id}]")));
        }
        let tag = cfg
            .tags
            .get(id)
            .ok_or_else(|| invalid(format!("变量 [{id}] 不存在")))?;
        let read = cfg
            .tags
            .get(p.feedback())
            .ok_or_else(|| invalid(format!("回读变量 [{}] 不存在", p.feedback())))?;
        if tag.data_type != read.data_type || (p.feedback() != id && read.scope != "external") {
            return Err(invalid(format!(
                "[{id}] 独立回读点必须是相同类型的外部变量"
            )));
        }
        let mut v = convert(tag, &p.value)?;
        if tag.scope == "external"
            && let Some(device) = cfg.devices.get(&tag.device_id)
        {
            if let Some(validate_write) = scada_driver::driver(&device.driver_type)?.validate_write
            {
                validate_write(device, tag, &tag.raw_command(&v)?)?;
                // These PLC drivers map the legacy Float type to a 32-bit value.
                if tag.scale().is_none()
                    && tag.data_type == Kind::Float
                    && let TagValue::Float(n) = &mut v
                {
                    *n = (*n as f32) as f64;
                }
            }
            match device.driver_type.as_str() {
                "mqtt"
                    if tag.address.split('#').next().map(str::trim)
                        == read.address.split('#').next().map(str::trim) =>
                {
                    return Err(invalid(format!(
                        "[{id}] MQTT 命令需要不同主题的独立反馈，避免回显被当作设备确认"
                    )));
                }
                _ => {}
            }
        }
        let float = tag.scale().is_some()
            || matches!(tag.data_type, Kind::Float | Kind::Float32 | Kind::Float64);
        if p.tolerance < 0. || (!float && p.tolerance != 0.) || p.group.len() > 128 {
            return Err(invalid(format!(
                "[{id}] 分组或回读容差无效，仅浮点或换算变量支持非零容差"
            )));
        }
        if p.min.is_some() || p.max.is_some() {
            let n = v
                .as_f64()
                .ok_or_else(|| invalid(format!("[{id}] 参数范围无效")))?;
            if !matches!(v, TagValue::Int(_) | TagValue::Float(_))
                || p.min.is_some_and(|lo| n < lo)
                || p.max.is_some_and(|hi| n > hi)
            {
                return Err(invalid(format!("[{id}] 超出配方允许范围")));
            }
        }
        if tag.scale().is_some() {
            let (actual, _, _) =
                tag.engineering_sample(tag.raw_command(&v)?, scada_core::TagQuality::Good);
            if !same(&actual, &v, p.tolerance) {
                return Err(invalid(format!(
                    "[{id}] 设备分辨率无法满足设定值，请调整工程值或回读容差"
                )));
            }
            if let Some(x) = actual.as_f64()
                && (p.min.is_some_and(|lo| x < lo) || p.max.is_some_and(|hi| x > hi))
            {
                return Err(invalid(format!("[{id}] 换算后超出配方允许范围")));
            }
        }
        values.push(v);
    }
    for p in &recipe.params {
        if p.feedback() != p.tag_id && seen.iter().any(|target| target.as_str() == p.feedback()) {
            return Err(invalid("独立回读点不能同时作为批次写入目标"));
        }
    }
    Ok(values)
}

fn parse(raw: &Value) -> Result<Recipe> {
    let recipe: Recipe =
        serde_json::from_value(raw.clone()).map_err(|e| invalid(format!("配方格式错误：{e}")))?;
    if raw.get("description").is_some_and(|v| !v.is_string())
        || rows(&raw["params"]).iter().any(|p| {
            ["label", "unit", "id"]
                .iter()
                .any(|k| p.get(*k).is_some_and(|v| !v.is_string()))
                || !matches!(
                    p["value"],
                    Value::String(_) | Value::Number(_) | Value::Bool(_)
                )
        })
    {
        return Err(invalid("配方描述、参数属性或参数值格式错误"));
    }
    Ok(recipe)
}
pub fn validate(raw: &Value, cfg: &Config) -> Result<()> {
    check(&parse(raw)?, cfg).map(|_| ())
}
fn rows(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

// Historical tags may since have been removed. Only a new save rebinds them.
pub fn validate_history(settings: &Value) -> Result<()> {
    let Some(raw) = settings.get("recipeVersions") else {
        return Ok(());
    };
    let mut ids = HashSet::new();
    let mut series = HashMap::new();
    for entry in raw.as_array().ok_or_else(|| invalid("配方版本应为列表"))? {
        let recipe = parse(&entry["recipe"])?;
        let (last, count) = series.entry(recipe.id).or_insert((0u64, 0));
        let number = entry["number"].as_u64().unwrap_or_default();
        let id = serde_json::from_value::<Uuid>(entry["id"].clone())
            .map_err(|_| invalid("配方版本 ID 无效"))?;
        if !ids.insert(id)
            || *count >= 20
            || number <= *last
            || number > 9_007_199_254_740_991
            || recipe.params.len() > 128
            || !entry["author"].is_string()
            || serde_json::from_value::<DateTime<Utc>>(entry["at"].clone()).is_err()
        {
            return Err(invalid("配方版本重复、超限或元数据无效"));
        }
        *last = number;
        *count += 1;
    }
    Ok(())
}

// Keep server-authored history separate from the editable recipe. Reverting is a new version.
pub fn version(old: &Value, next: &mut Value, cfg: &Config, user: &User) -> Result<()> {
    let mut history = rows(&old["recipeVersions"]).to_vec();
    if next.get("recipes").is_some() && !next["recipes"].is_array() {
        return Err(invalid("配方应为列表"));
    }
    if old["recipes"] != next["recipes"]
        && next.get("recipes").is_some()
        && !history.is_empty()
        && next["recipeVersions"] != old["recipeVersions"]
    {
        return Err(invalid("配方版本已变更，请刷新后再编辑"));
    }
    let mut ids = HashSet::new();
    for raw in rows(&next["recipes"]) {
        let recipe = parse(raw)?;
        if !ids.insert(recipe.id.clone()) {
            return Err(invalid("配方 ID 重复"));
        }
        let last = history
            .iter()
            .rev()
            .find(|v| v["recipe"]["id"] == recipe.id);
        if last.is_some_and(|v| v["recipe"] == *raw) {
            continue;
        }
        check(&recipe, cfg)?;
        let number = last
            .and_then(|v| v["number"].as_u64())
            .unwrap_or(0)
            .saturating_add(1);
        history.push(json!({"id":Uuid::new_v4(),"number":number,"recipe":raw,"author":user.name,"at":Utc::now()}));
        if history
            .iter()
            .filter(|v| v["recipe"]["id"] == recipe.id)
            .count()
            > 20
        {
            if let Some(i) = history.iter().position(|v| v["recipe"]["id"] == recipe.id) {
                history.remove(i);
            }
        }
    }
    if !history.is_empty() {
        if !next.is_object() {
            return Err(invalid("工程设置必须是对象"));
        }
        next["recipeVersions"] = Value::Array(history);
    } else if let Some(obj) = next.as_object_mut() {
        obj.remove("recipeVersions");
    }
    Ok(())
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
enum Action {
    Apply,
    Retry,
    Restore,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    action: Action,
    recipe_id: String,
    version_id: Uuid,
    source_id: Option<Uuid>,
    request_id: Uuid,
    epoch: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Item {
    tag_id: String,
    feedback: String,
    group: String,
    before: TagValue,
    feedback_before: TagValue,
    #[serde(skip)]
    expected_command: TagValue,
    target: TagValue,
    actual: Option<TagValue>,
    attempts: u8,
    status: &'static str,
    error: Option<String>,
    #[serde(skip)]
    tolerance: f64,
    #[serde(skip)]
    changed: bool,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Run {
    id: Uuid,
    recipe_id: String,
    version_id: Uuid,
    version: u64,
    name: String,
    action: Action,
    source_id: Option<Uuid>,
    operator: String,
    started_at: DateTime<Utc>,
    finished_at: Option<DateTime<Utc>>,
    status: &'static str,
    items: Vec<Item>,
    error: Option<String>,
    alarm_id: Option<Uuid>,
    epoch: u64,
}

#[derive(Default)]
struct Ledger {
    runs: VecDeque<Run>,
    epoch: u64,
}
pub struct Manager {
    accounts: Arc<Accounts>,
    ledger: Mutex<Ledger>,
    pub events: broadcast::Sender<Value>,
}
impl Manager {
    pub fn new(accounts: Arc<Accounts>) -> Self {
        Self {
            accounts,
            ledger: Default::default(),
            events: broadcast::channel(64).0,
        }
    }
    pub fn invalidate(&self) {
        self.ledger.lock().unwrap().epoch += 1;
    }
    pub fn busy(&self) -> bool {
        self.ledger
            .lock()
            .unwrap()
            .runs
            .front()
            .is_some_and(|r| r.finished_at.is_none())
    }
    pub fn reserved(&self, id: &str) -> bool {
        self.ledger
            .lock()
            .unwrap()
            .runs
            .front()
            .is_some_and(|r| r.finished_at.is_none() && r.items.iter().any(|it| it.tag_id == id))
    }
    fn update(&self, run: &Run) {
        let mut ledger = self.ledger.lock().unwrap();
        if let Some(current) = ledger.runs.front_mut().filter(|r| r.id == run.id) {
            *current = run.clone();
        }
    }
}

pub(crate) fn same(a: &TagValue, b: &TagValue, tol: f64) -> bool {
    match (a, b) {
        (TagValue::Float(_), _) | (_, TagValue::Float(_)) => a
            .as_f64()
            .zip(b.as_f64())
            .is_some_and(|(x, y)| (x - y).abs() <= tol),
        (TagValue::String(_), TagValue::Int(_)) | (TagValue::Int(_), TagValue::String(_)) => {
            a.as_str_val() == b.as_str_val()
        }
        _ => a == b,
    }
}

fn sample(rt: &ProjectRuntime, id: &str) -> Result<TagValue> {
    rt.db
        .get_point(id)
        .filter(|p| p.quality == TagQuality::Good && p.value != TagValue::Null)
        .map(|p| p.value)
        .ok_or_else(|| invalid(format!("[{id}] 缺少良好质量的回读值")))
}

fn prepare(
    rt: &ProjectRuntime,
    state: &RunState,
    settings: &Value,
    id: &str,
    user: &User,
) -> Result<(Run, Recipe)> {
    if !state.running || state.deleted {
        return Err(invalid("工程未运行"));
    }
    let raw = rows(&settings["recipes"])
        .iter()
        .find(|r| r["id"] == id)
        .ok_or_else(|| invalid("请先保存配方版本"))?;
    let version = rows(&settings["recipeVersions"])
        .iter()
        .rev()
        .find(|v| v["recipe"]["id"] == id && v["recipe"] == *raw)
        .ok_or_else(|| invalid("请先保存配方版本"))?;
    let recipe = parse(raw)?;
    if recipe.template || recipe.params.is_empty() {
        return Err(invalid("模板或空配方不能下发"));
    }
    let values = check(&recipe, &state.config)?;
    let mut items = vec![];
    for (p, target) in recipe.params.iter().zip(values) {
        if !user.can_write(rt.id, &p.tag_id) {
            return Err(ScadaError::Forbidden(format!("未授权写入 [{}]", p.tag_id)));
        }
        let tag = &state.config.tags[&p.tag_id];
        let before = sample(rt, &p.tag_id)?;
        let feedback_before = if p.feedback() == p.tag_id {
            before.clone()
        } else {
            sample(rt, p.feedback())?
        };
        RealTimeDb::validate_write(tag, &before)
            .map_err(|_| invalid(format!("[{}] 原值不能安全恢复", p.tag_id)))?;
        items.push(Item {
            tag_id: p.tag_id.clone(),
            feedback: p.feedback().into(),
            group: p.group.clone(),
            expected_command: before.clone(),
            before,
            feedback_before,
            target,
            actual: None,
            attempts: 0,
            status: "pending",
            error: None,
            tolerance: p.tolerance,
            changed: false,
        });
    }
    Ok((
        Run {
            id: Uuid::new_v4(),
            version_id: serde_json::from_value(version["id"].clone())
                .map_err(|_| invalid("版本 ID 无效"))?,
            version: version["number"].as_u64().unwrap_or_default(),
            name: recipe.name.clone(),
            recipe_id: id.into(),
            action: Action::Apply,
            source_id: None,
            operator: user.name.clone(),
            started_at: Utc::now(),
            finished_at: None,
            status: "running",
            items,
            error: None,
            alarm_id: None,
            epoch: rt.recipes.ledger.lock().unwrap().epoch,
        },
        recipe,
    ))
}

pub async fn preview(
    Extension(rt): Extension<Arc<ProjectRuntime>>,
    Extension(user): Extension<User>,
    Path(id): Path<String>,
) -> std::result::Result<Json<Value>, ApiError> {
    let state = rt.state.read().await;
    let project = rt.storage.get_project(rt.id).await?;
    let (run, _) = prepare(&rt, &state, &project.settings, &id, &user)?;
    Ok(Json(json!(run)))
}

pub async fn list(Extension(rt): Extension<Arc<ProjectRuntime>>) -> Json<Value> {
    let ledger = rt.recipes.ledger.lock().unwrap();
    Json(json!({"runs":ledger.runs,"epoch":ledger.epoch}))
}

// Keep the first snapshot across retries. Do not overwrite subsequent operator changes.
fn followup(run: &mut Run, last: &Run, action: Action) -> Result<()> {
    if last.epoch != run.epoch
        || last.version_id != run.version_id
        || last.recipe_id != run.recipe_id
        || last.items.len() != run.items.len()
    {
        return Err(invalid("批次或配置已变更，不能沿用原值"));
    }
    if action == Action::Retry && (last.status != "failed" || last.action == Action::Restore) {
        return Err(invalid("仅可重试失败的下发批次"));
    }
    if last.action == Action::Restore && last.status == "success" {
        return Err(invalid("此批次已恢复"));
    }
    run.source_id = Some(last.id);
    for (item, old) in run.items.iter_mut().zip(&last.items) {
        let current = item.feedback_before.clone();
        let command = item.before.clone();
        item.before = old.before.clone();
        item.changed = old.changed;
        if old.status == "unknown" {
            return Err(invalid(format!(
                "[{}] 上次写入结果未知，需人工核实",
                item.tag_id
            )));
        }
        if action == Action::Restore {
            item.target = old.before.clone();
            if !old.changed
                || (same(&command, &item.target, 0.)
                    && same(&current, &item.target, item.tolerance))
            {
                item.status = "skipped";
                item.changed = false;
                continue;
            }
        }
        if item.feedback != item.tag_id && !same(&command, &old.expected_command, 0.) {
            return Err(invalid(format!("[{}] 命令值已变化，拒绝覆盖", item.tag_id)));
        }
        let expected = old.actual.as_ref().unwrap_or(&old.feedback_before);
        if !same(&current, expected, item.tolerance) {
            return Err(invalid(format!("[{}] 回读已变化，拒绝覆盖", item.tag_id)));
        }
        item.actual = old.actual.clone();
        if action == Action::Retry && old.status == "verified" {
            item.status = "verified";
        }
    }
    if run.items.iter().all(|i| i.status != "pending") {
        return Err(invalid("没有需要处理的参数"));
    }
    Ok(())
}

pub async fn submit(
    Extension(rt): Extension<Arc<ProjectRuntime>>,
    Extension(user): Extension<User>,
    Json(req): Json<Request>,
) -> std::result::Result<Response, ApiError> {
    let state = rt.lock().await?;
    let project = rt.storage.get_project(rt.id).await?;
    let (mut run, recipe) = prepare(&rt, &state, &project.settings, &req.recipe_id, &user)?;
    if run.version_id != req.version_id || run.epoch != req.epoch {
        return Err(invalid("下发版本已过期，请重新校验").into());
    }
    run.action = req.action;
    run.id = req.request_id;
    {
        let mut ledger = rt.recipes.ledger.lock().unwrap();
        if ledger.runs.iter().any(|old| old.id == run.id) {
            return Err(invalid("该请求已提交，请查询批次状态").into());
        }
        if ledger
            .runs
            .front()
            .is_some_and(|old| old.finished_at.is_none())
        {
            return Err(invalid("工程已有配方任务正在执行").into());
        }
        if req.action != Action::Apply {
            let source = ledger
                .runs
                .front()
                .filter(|s| Some(s.id) == req.source_id)
                .ok_or_else(|| invalid("只能处理工程最近一次执行，请刷新"))?;
            followup(&mut run, source, req.action)?;
        }
        ledger.runs.push_front(run.clone());
        ledger.runs.truncate(20);
    }
    let mut response = (StatusCode::ACCEPTED, Json(run.clone())).into_response();
    response.extensions_mut().insert(Trace(json!({"recipeId":run.recipe_id,"runId":run.id,"versionId":run.version_id,"operation":run.action})));
    drop(state);
    tokio::spawn(async move {
        execute(rt, run, recipe, user).await;
    });
    Ok(response)
}

fn permitted(
    rt: &ProjectRuntime,
    state: &RunState,
    run: &Run,
    user: &User,
    id: &str,
) -> Result<()> {
    if !state.running || state.deleted || rt.recipes.ledger.lock().unwrap().epoch != run.epoch {
        return Err(invalid("工程已停机或运行配置已变更"));
    }
    if !rt
        .recipes
        .accounts
        .by_name(&user.name)
        .is_some_and(|u| u.revision == user.revision && u.can_write(rt.id, id))
    {
        return Err(ScadaError::Forbidden("下发权限已变化".into()));
    }
    Ok(())
}

async fn attempt(
    rt: &ProjectRuntime,
    run: &mut Run,
    i: usize,
    user: &User,
    ms: u64,
) -> Result<bool> {
    let id = run.items[i].tag_id.clone();
    let started;
    {
        let state = rt.state.read().await;
        permitted(rt, &state, run, user, &id)?;
        let item = &mut run.items[i];
        if item.feedback != id && !same(&sample(rt, &id)?, &item.expected_command, 0.) {
            return Err(invalid(format!("[{id}] 命令值已变化，停止写入")));
        }
        let current = sample(rt, &item.feedback)?;
        if !same(
            &current,
            item.actual.as_ref().unwrap_or(&item.feedback_before),
            item.tolerance,
        ) {
            return Err(invalid(format!("[{id}] 写入前回读值已变化")));
        }
        let target = item.target.clone();
        item.attempts += 1;
        item.status = "writing";
        item.actual = None;
        rt.recipes.update(run);
        let prior = Utc::now();
        let _guard = rt.db.reserve_write(&id)?;
        if let Err(e) = rt.write_reserved(&state, &id, target).await {
            let msg = e.to_string();
            // The driver may already have sent the command. Only explicit non-delivery is retryable.
            let retry = matches!(&e,ScadaError::Driver(reason) if
                reason==&format!("device '{}' is not running",state.config.tags[&id].device_id)
                || reason.starts_with(&format!("{id} 写入异常 ")));
            if !retry && matches!(e, ScadaError::Driver(_)) {
                run.items[i].status = "unknown";
            }
            if retry {
                run.items[i].error = Some(msg);
                return Ok(false);
            }
            return Err(e);
        }
        let tag = &state.config.tags[&id];
        started = if tag.scope == "external" || run.items[i].feedback != id {
            Utc::now()
        } else {
            prior
        };
    }
    run.items[i].expected_command = run.items[i].target.clone();
    run.items[i].changed = true;
    run.items[i].status = "verifying";
    rt.recipes.update(run);
    let deadline = tokio::time::Instant::now() + Duration::from_millis(ms);
    loop {
        let state = rt.state.read().await;
        permitted(rt, &state, run, user, &id)?;
        let item = &mut run.items[i];
        if let Some(pt) = rt.db.get_point(&item.feedback).filter(|pt| {
            pt.ts >= started && pt.quality == TagQuality::Good && pt.value != TagValue::Null
        }) {
            let matched = same(&pt.value, &item.target, item.tolerance);
            item.actual = Some(pt.value);
            if matched {
                return Ok(true);
            }
        } else {
            item.actual = None;
        }
        if tokio::time::Instant::now() >= deadline {
            if item.actual.is_none() {
                item.status = "unknown";
                return Err(invalid("未收到新的有效反馈，写入结果未知"));
            }
            item.error = Some("回读值与目标不符".into());
            return Ok(false);
        }
        drop(state);
        tokio::time::sleep(Duration::from_millis(35)).await;
    }
}

async fn audit(
    rt: &ProjectRuntime,
    run: &Run,
    action: &str,
    info: Value,
    success: bool,
) -> Result<()> {
    rt.storage.record_audit(AuditLogEntry{operator:run.operator.clone(),action:action.into(),target:run.name.clone(),
        payload:json!({"projectId":rt.id,"recipeId":run.recipe_id,"runId":run.id,"versionId":run.version_id,"number":run.version,
            "operation":run.action,"sourceId":run.source_id,"eventId":run.alarm_id,"detail":info}),
        success,message:run.error.clone().unwrap_or_else(||run.status.into())}).await
}

async fn execute(rt: Arc<ProjectRuntime>, mut run: Run, recipe: Recipe, user: User) {
    let mut order: Vec<_> = (0..run.items.len()).collect();
    if run.action == Action::Restore {
        order.reverse();
    }
    for i in order {
        if run.items[i].status != "pending" {
            continue;
        }
        for n in 0..=recipe.retries {
            if n > 0 {
                run.items[i].status = "retrying";
                rt.recipes.update(&run);
                tokio::time::sleep(Duration::from_millis(200 * n as u64)).await;
            }
            run.items[i].error = None;
            let result = attempt(&rt, &mut run, i, &user, recipe.timeout_ms).await;
            let item = &mut run.items[i];
            let retry = matches!(result, Ok(false)) && n < recipe.retries;
            match result {
                Ok(true) => {
                    item.status = "verified";
                    item.changed = !same(&item.before, &item.target, 0.);
                }
                other => {
                    if let Err(e) = other {
                        item.error = Some(e.to_string());
                    }
                    if item.status != "unknown" {
                        item.status = "failed";
                    }
                }
            }
            let ok = item.status == "verified";
            let details = json!(item);
            if let Err(e) = audit(&rt, &run, "recipe_item", details, ok).await {
                run.items[i].error = Some(format!("写入审计失败：{e}"));
                if run.items[i].status != "unknown" {
                    run.items[i].status = "failed";
                }
                break;
            }
            rt.recipes.update(&run);
            if !retry {
                break;
            }
        }
        if run.items[i].status != "verified" {
            let failed = &run.items[i];
            run.error = Some(format!(
                "[{}] {}",
                failed.tag_id,
                failed.error.as_deref().unwrap_or("下发失败")
            ));
            if !rt.state.read().await.deleted {
                run.alarm_id = Some(rt.alarms.recipe_failure(
                    &run.recipe_id,
                    &run.name,
                    &failed.tag_id,
                    run.error.as_deref().unwrap(),
                ));
            }
            for item in &mut run.items {
                if item.status == "pending" {
                    item.status = "skipped";
                }
            }
            break;
        }
    }
    run.status = if run.error.is_some() {
        "failed"
    } else {
        "success"
    };
    if let Err(e) = audit(
        &rt,
        &run,
        "recipe_result",
        json!({"status":run.status}),
        run.error.is_none(),
    )
    .await
    {
        tracing::error!(%e,"recipe completion audit failed");
        run.error.get_or_insert(format!("保存批次审计失败：{e}"));
        run.status = "failed";
    }
    run.finished_at = Some(Utc::now());
    rt.recipes.update(&run);
    let _ = rt.recipes.events.send(
        json!({"type":"recipe","recipeId":run.recipe_id,"name":run.name,"version":run.version,
        "runId":run.id,"action":run.action,"status":run.status,"alarmId":run.alarm_id}),
    );
}
