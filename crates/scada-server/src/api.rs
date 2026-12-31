use crate::{
    auth::User,
    runtime::{Config, ProjectRuntime, RunState},
};
use axum::Extension;
use std::sync::Arc;
use std::sync::atomic::Ordering;

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use chrono::{Duration, Utc};

use scada_core::{
    AlarmEvent, AlarmRule, CreateProjectRequest, CreateScreenRequest, DeviceConfig, Project,
    ScadaError, Screen, TagDefinition, TagWithSnapshot, UpdateProjectRequest, UpdateScreenRequest,
    WriteTagRequest, WriteTagResponse,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use crate::AppState;

pub struct ApiError(pub ScadaError);

impl From<ScadaError> for ApiError {
    fn from(value: ScadaError) -> Self {
        Self(value)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = match &self.0 {
            ScadaError::NotFound(_) => StatusCode::NOT_FOUND,
            ScadaError::Validation(_) => StatusCode::BAD_REQUEST,
            ScadaError::Forbidden(_) => StatusCode::FORBIDDEN,
            ScadaError::Driver(_) => StatusCode::BAD_GATEWAY,
            ScadaError::Storage(_) => StatusCode::INTERNAL_SERVER_ERROR,
        };
        (status, Json(json!({ "error": self.0.to_string() }))).into_response()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    status: &'static str,
    storage_backend: &'static str,
    uptime_secs: i64,
    active_ws_clients: usize,
    tag_count: usize,
}

pub async fn serial_ports(Extension(user): Extension<User>) -> Result<Json<Vec<String>>, ApiError> {
    if user.role != crate::auth::Role::Admin {
        return Err(ScadaError::Forbidden("仅管理员可查看采集主机串口".into()).into());
    }
    let ports = tokio::task::spawn_blocking(scada_driver::serial_ports)
        .await
        .map_err(|e| ScadaError::Driver(e.to_string()))??;
    Ok(Json(ports))
}

pub async fn health(
    State(state): State<AppState>,
    Extension(user): Extension<User>,
) -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok",
        storage_backend: state.storage.backend_name(),
        uptime_secs: (Utc::now() - state.started_at).num_seconds(),
        active_ws_clients: state.active_ws.load(Ordering::Relaxed),
        tag_count: state.manager.visible_tag_count(&user).await,
    })
}

type Runtime = Arc<ProjectRuntime>;

pub async fn opcua(
    Extension(runtime): Extension<Runtime>,
    Path(operation): Path<String>,
    Json(input): Json<scada_driver::opcua::ToolRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    Ok(Json(
        scada_driver::opcua::tool(&runtime.opcua_root, &operation, input).await?,
    ))
}

fn invalid(msg: &str) -> ApiError {
    ApiError(ScadaError::Validation(msg.into()))
}
pub(crate) fn owner(rt: &Runtime, project: Option<Uuid>) -> Result<(), ApiError> {
    if project.is_some_and(|id| id != rt.id) {
        return Err(invalid("projectId mismatch"));
    }
    Ok(())
}

pub async fn list_projects(
    State(state): State<AppState>,
    Extension(user): Extension<User>,
) -> Result<Json<Vec<Project>>, ApiError> {
    Ok(Json(
        state
            .storage
            .list_projects()
            .await?
            .into_iter()
            .filter(|p| user.permits(p.id))
            .collect(),
    ))
}
pub async fn get_project(Extension(rt): Extension<Runtime>) -> Result<Json<Project>, ApiError> {
    Ok(Json(rt.storage.get_project(rt.id).await?))
}

pub async fn create_project(
    State(state): State<AppState>,
    Json(req): Json<CreateProjectRequest>,
) -> Result<Response, ApiError> {
    if req.name.trim().is_empty() {
        return Err(ScadaError::Validation("project name is required".into()).into());
    }
    let now = Utc::now();
    let project = Project {
        id: Uuid::new_v4(),
        name: req.name.trim().to_string(),
        group_name: req
            .group_name
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "默认工程组".into()),
        description: req.description.unwrap_or_default(),
        status: "stopped".into(),
        settings: json!({
            "defaultWidth": 1280,
            "defaultHeight": 760,
            "defaultBg": "#121212",
            "sampleIntervalMs": 500,
            "retentionDays": 90
        }),
        i18n: json!({ "languages": ["zh-CN", "en-US"], "entries": [] }),
        created_at: now,
        updated_at: now,
    };
    let saved = state.storage.save_project(project).await?;
    state.manager.add(state.storage.clone(), &saved).await?;
    let mut res = (StatusCode::CREATED, Json(saved.clone())).into_response();
    res.extensions_mut().insert(saved.id);
    Ok(res)
}

async fn transition(
    rt: &Runtime,
    state: &mut RunState,
    project: Project,
    force: bool,
    policy: Option<scada_core::history::HistoryPolicy>,
) -> Result<Json<Project>, ApiError> {
    if !matches!(project.status.as_str(), "running" | "stopped") {
        return Err(invalid("invalid project status"));
    }
    let running = project.status == "running";
    if running {
        state.config.validate()?;
    }
    let scripts = if !running && policy.is_none() {
        state.scripts.clone()
    } else {
        Arc::new(crate::automation::parse(&project.settings, &state.config)?)
    };
    let changed = state.scripts != scripts;
    let plans = if policy.is_some() {
        Some(crate::engineering::alarm_plans(
            &project.settings,
            &state.config,
        )?)
    } else {
        None
    };
    let saved = rt.storage.save_project(project).await?;
    if let Some(plans) = plans {
        rt.alarms.set_groups(plans);
        rt.notify();
    }
    if changed && running {
        state.scripts = scripts.clone();
        if state.running {
            rt.schedule(state, false).await;
        }
    }
    if let Some(policy) = policy {
        rt.set_policy(state, policy).await;
    }
    if running != state.running || force {
        rt.apply(state, state.config.clone(), running, force)
            .await?;
    }
    if changed && !running {
        state.scripts = scripts;
    }
    rt.refresh_consumers(state, &saved.settings);
    Ok(Json(saved))
}

pub async fn lifecycle(
    Extension(rt): Extension<Runtime>,
    Path((_id, action)): Path<(Uuid, String)>,
) -> Result<Json<Project>, ApiError> {
    let mut state = rt.lock().await?;
    let mut project = rt.storage.get_project(rt.id).await?;
    match action.as_str() {
        "start" => project.status = "running".into(),
        "stop" => project.status = "stopped".into(),
        "reload" if state.running => {}
        _ => {
            return Err(invalid(
                "expected start, stop, or reload for a running project",
            ));
        }
    }
    transition(&rt, &mut state, project, action == "reload", None).await
}

pub async fn update_project(
    Extension(user): Extension<User>,
    Extension(ctx): Extension<crate::packages::BackupContext>,
    Extension(rt): Extension<Runtime>,
    Json(req): Json<UpdateProjectRequest>,
) -> Result<Json<Project>, ApiError> {
    let mut state = rt.lock().await?;
    let mut p = rt.storage.get_project(rt.id).await?;
    if req.name.trim().is_empty() {
        return Err(invalid("project name is required"));
    }
    p.name = req.name;
    p.group_name = req.group_name.unwrap_or(p.group_name);
    p.description = req.description.unwrap_or(p.description);
    p.status = req.status.unwrap_or(p.status);
    let policy = req
        .settings
        .as_ref()
        .map(scada_core::history::HistoryPolicy::parse)
        .transpose()?;
    if let Some(settings) = &req.settings
        && settings.get("deviceTemplates") != p.settings.get("deviceTemplates")
    {
        let screens = rt.storage.list_screens(rt.id).await?;
        crate::validation::validate_templates(settings, &screens, &state.config)?;
    }
    if let Some(mut settings) = req.settings {
        scada_core::history::HistoryPolicy::validate_conditions(&settings, &state.config.tags)?;
        // Instance baselines are only advanced by a reviewed template operation.
        if let Some(obj) = settings.as_object_mut() {
            obj.remove("structureLinks");
            if let Some(links) = p.settings.get("structureLinks") {
                obj.insert("structureLinks".into(), links.clone());
            }
        }
        let holds = crate::engineering::group_holds(&p.settings);
        if let Some(obj) = settings.as_object_mut() {
            obj.remove("alarmGroupHolds");
            if !holds.is_empty() {
                obj.insert("alarmGroupHolds".into(), json!(holds));
            }
        } else {
            return Err(invalid("工程设置必须是对象"));
        }
        if settings["alarmGroups"] != p.settings["alarmGroups"] {
            let plans = crate::engineering::alarm_plans(&settings, &state.config)?;
            if holds.keys().any(|id| !plans.contains_key(id)) {
                return Err(invalid("请先解除整组抑制再删除该报警组"));
            }
        }
        if settings["udts"] != p.settings["udts"] {
            crate::engineering::structures(&settings, &state.config)?;
        }
        if settings["scripts"] != p.settings["scripts"] {
            crate::automation::authorize(&mut settings, &state, &rt, &user)?;
        }
        if settings["recipes"] != p.settings["recipes"] && rt.recipes.busy() {
            return Err(invalid("配方任务执行中，请稍后再修改"));
        }
        crate::recipes::version(&p.settings, &mut settings, &state.config, &user)?;
        p.settings = settings;
    }
    p.i18n = req.i18n.unwrap_or(p.i18n);
    rt.backup(&mut state, &ctx).await?;
    transition(&rt, &mut state, p, false, policy).await
}

pub async fn delete_project(
    State(app): State<AppState>,
    Extension(rt): Extension<Runtime>,
) -> Result<StatusCode, ApiError> {
    let mut state = rt.lock().await?;
    rt.storage.delete_project(rt.id).await?;
    state.deleted = true;
    rt.apply(&mut state, Config::default(), false, false)
        .await?;
    app.manager.remove(rt.id).await;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn list_devices(Extension(rt): Extension<Runtime>) -> Json<Vec<DeviceConfig>> {
    Json(
        rt.state
            .read()
            .await
            .config
            .devices
            .values()
            .cloned()
            .collect(),
    )
}

pub async fn save_device(
    Extension(ctx): Extension<crate::packages::BackupContext>,
    Extension(rt): Extension<Runtime>,
    Json(mut dev): Json<DeviceConfig>,
) -> Result<(StatusCode, Json<DeviceConfig>), ApiError> {
    owner(&rt, dev.project_id)?;
    dev.project_id = Some(rt.id);
    if dev.id.trim().is_empty() || dev.name.trim().is_empty() {
        return Err(invalid("device id and name are required"));
    }
    let mut state = rt.lock().await?;
    let mut cfg = state.config.clone();
    cfg.devices.insert(dev.id.clone(), dev.clone());
    cfg.validate()?;
    rt.backup(&mut state, &ctx).await?;
    let saved = rt.storage.save_device(dev).await?;
    let running = state.running;
    rt.apply(&mut state, cfg, running, false).await?;
    Ok((StatusCode::CREATED, Json(saved)))
}

pub(crate) async fn check_references(
    rt: &Runtime,
    state: &RunState,
    cfg: &Config,
) -> Result<(), ApiError> {
    for script in state.scripts.iter().filter(|s| s.active()) {
        script.validate(cfg, true)?;
    }
    let removed: std::collections::HashSet<_> = state
        .config
        .tags
        .keys()
        .filter(|id| !cfg.tags.contains_key(*id))
        .cloned()
        .collect();
    for mut rule in rt.alarms.list_rules() {
        if rule
            .inputs()
            .any(|id| state.config.tags.get(id) != cfg.tags.get(id) && cfg.tags.contains_key(id))
        {
            crate::alarms::validate_rule(&mut rule, cfg)?;
        }
    }
    if cfg.tags.iter().any(|(id, tag)| {
        state
            .config
            .tags
            .get(id)
            .is_some_and(|old| old.data_type != tag.data_type)
    }) {
        scada_core::history::HistoryPolicy::validate_conditions(
            &rt.storage.get_project(rt.id).await?.settings,
            &cfg.tags,
        )?;
    }
    if removed.is_empty() {
        return Ok(());
    }
    let mut data = rt.package(state).await?;
    data.tags = cfg.tags.values().cloned().collect();
    let refs = crate::validation::references(&data, cfg, removed);
    if let Some(hit) = refs.first() {
        return Err(invalid(&format!(
            "无法删除或改名，变量 {} 仍被 {} 引用，请先解除绑定",
            hit.tag_id, hit.location
        )));
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct Preview {
    id: String,
    tags: Vec<TagDefinition>,
    removed: Vec<String>,
}

pub(crate) fn edit_definitions(
    rt: &Runtime,
    definitions: &mut std::collections::BTreeMap<String, TagDefinition>,
    tags: &mut [TagDefinition],
    removed: &[String],
) -> Result<(), ApiError> {
    let mut seen = std::collections::HashSet::new();
    for id in removed {
        if definitions.get(id).is_some_and(|t| t.scope == "system") {
            return Err(invalid("系统点不可删除"));
        }
        if !seen.insert(id.clone()) || definitions.remove(id).is_none() {
            return Err(invalid("待删除变量重复或不存在，请刷新点表"));
        }
    }
    for t in tags {
        owner(rt, t.project_id)?;
        t.project_id = Some(rt.id);
        if !seen.insert(t.id.clone()) {
            return Err(invalid("点表包含重复或同时删除的变量"));
        }
        if (t.scope == "system"
            || definitions
                .get(&t.id)
                .is_some_and(|old| old.scope == "system"))
            && definitions.get(&t.id) != Some(t)
        {
            return Err(invalid("系统点不可修改"));
        }
        definitions.insert(t.id.clone(), t.clone());
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessingPreview {
    tag: TagDefinition,
    values: Vec<Option<f64>>,
    interval_ms: u64,
}
pub async fn preview_processing(
    Extension(rt): Extension<Runtime>,
    Json(d): Json<ProcessingPreview>,
) -> Result<Json<serde_json::Value>, ApiError> {
    use scada_core::{TagDataType, TagQuality, TagValue};
    let t = &d.tag;
    owner(&rt, t.project_id)?;
    if !(1..=256).contains(&d.values.len())
        || !(1..=86400000).contains(&d.interval_ms)
        || t.processing.is_empty()
    {
        return Err(invalid(
            "请提供处理步骤、1–256 个样本和 1–86400000 ms 的间隔",
        ));
    }
    let modbus = rt
        .state
        .read()
        .await
        .config
        .devices
        .get(&t.device_id)
        .is_some_and(|d| scada_driver::is_modbus(&d.driver_type));
    t.validate_numeric(modbus)?;
    let mut processor = scada_rtdb::processing::Processor::default();
    let start = tokio::time::Instant::now();
    let mut rows = vec![];
    for (i, input) in d.values.into_iter().enumerate() {
        let mut trace = vec![];
        let (v, q) = match input {
            None => (TagValue::Null, TagQuality::Bad),
            Some(n) if t.data_type == TagDataType::Bool => {
                if n != 0. && n != 1. {
                    return Err(invalid("布尔样本请使用 0 或 1"));
                }
                (TagValue::Bool(n == 1.), TagQuality::Good)
            }
            Some(n) => (TagValue::Float(n), TagQuality::Good),
        };
        let ms = i as u64 * d.interval_ms;
        let (value, quality, reason) = processor.sample(
            t,
            v,
            q,
            start + std::time::Duration::from_millis(ms),
            Some(&mut trace),
        );
        rows.push(json!({"ms":ms,"input":input,"trace":trace,"value":value,"quality":quality,"reason":if input.is_none(){"communication"}else{reason}}));
    }
    Ok(Json(json!(rows)))
}

pub async fn preview_calculation(
    Extension(rt): Extension<Runtime>,
    Json(mut draft): Json<Preview>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let state = rt.state.read().await;
    let mut tags = state.config.tags.clone();
    edit_definitions(&rt, &mut tags, &mut draft.tags, &draft.removed)?;
    let plan = scada_rtdb::calculation::Plan::compile(&tags)?;
    let graph = plan
        .analyze(&draft.id)
        .ok_or_else(|| invalid("请选择计算变量"))?;
    let ids: Vec<_> = graph.leaves.iter().map(|id| id.to_string()).collect();
    let mut inputs: std::collections::HashMap<_, _> = rt
        .db
        .get_snapshot(&ids)
        .into_iter()
        .map(|p| (p.tag_id.clone(), p))
        .collect();
    let retained = if ids.iter().any(|id| {
        tags[id].retain
            && (!inputs.contains_key(id) || state.config.tags.get(id) != Some(&tags[id]))
    }) {
        rt.storage.retained(rt.id).await?
    } else {
        Default::default()
    };
    for id in ids {
        let t = &tags[&id];
        let old = state.config.tags.get(&id);
        if matches!(t.scope.as_str(), "internal" | "shared") {
            let current = inputs.remove(&id).map(|p| p.value);
            if let Some(value) = crate::runtime::local_value(t, old, current, &retained) {
                let (value, quality, _) = t.engineering_sample(value, scada_core::TagQuality::Good);
                inputs.insert(
                    id.clone(),
                    scada_core::TagPoint {
                        details: None,
                        raw_value: None,
                        tag_id: id,
                        value,
                        ts: Utc::now(),
                        quality,
                    },
                );
            }
        } else if old != Some(t) {
            inputs.remove(&id);
        }
    }
    drop(state);
    let (point, message) = graph.preview(inputs);
    Ok(Json(json!({
        "tagId": point.tag_id, "value":point.value, "quality":point.quality, "ts":point.ts,
        "message":message, "inputs":graph.inputs, "order":graph.order(), "affected":graph.affected
    })))
}

pub async fn tag_dependencies(
    Extension(rt): Extension<Runtime>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let state = rt.state.read().await;
    if !state.config.tags.contains_key(&id) {
        return Err(ScadaError::NotFound(format!("变量 {id} 不存在")).into());
    }
    let plan = scada_rtdb::calculation::Plan::compile(&state.config.tags)?;
    let graph = match plan.analyze(&id) {
        Some(g) => json!({"inputs":g.inputs, "order":g.order(), "affected":g.affected}),
        None => json!({"inputs":[], "order":[], "affected":plan.affected(&id)}),
    };
    Ok(Json(graph))
}

pub async fn tag_references(
    Extension(rt): Extension<Runtime>,
    Extension(user): Extension<User>,
    Path(id): Path<String>,
) -> Result<Json<Vec<crate::validation::Reference>>, ApiError> {
    let state = rt.state.read().await;
    let mut data = rt.package(&state).await?;
    data.screens = data
        .screens
        .into_iter()
        .filter_map(|s| user.project_screen(s))
        .collect();
    Ok(Json(crate::validation::references(
        &data,
        &state.config,
        [id].into_iter().collect(),
    )))
}

pub async fn delete_device(
    Extension(ctx): Extension<crate::packages::BackupContext>,
    Extension(rt): Extension<Runtime>,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let mut state = rt.lock().await?;
    let mut cfg = state.config.clone();
    cfg.devices.remove(&id);
    cfg.tags
        .retain(|_, t| t.device_id != id || t.scope != "external");
    check_references(&rt, &state, &cfg).await?;
    cfg.validate()?;
    rt.backup(&mut state, &ctx).await?;
    rt.storage.delete_device(rt.id, &id).await?;
    let running = state.running;
    rt.apply(&mut state, cfg, running, false).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn save_tag(
    Extension(ctx): Extension<crate::packages::BackupContext>,
    Extension(rt): Extension<Runtime>,
    Json(tag): Json<TagDefinition>,
) -> Result<(StatusCode, Json<TagDefinition>), ApiError> {
    let Json(mut saved) = save_tags_batch(
        Extension(ctx),
        Extension(rt),
        Json(TagBatch::Rows(vec![tag])),
    )
    .await?;
    Ok((StatusCode::CREATED, Json(saved.remove(0))))
}
pub async fn structure_preview(
    Extension(rt): Extension<Runtime>,
    Json(spec): Json<crate::engineering::Instance>,
) -> Result<Json<Vec<TagDefinition>>, ApiError> {
    let state = rt.lock().await?;
    let project = rt.storage.get_project(rt.id).await?;
    let tags = spec.expand(&project, &state.config)?;
    let mut next = state.config.clone();
    next.tags
        .extend(tags.iter().map(|t| (t.id.clone(), t.clone())));
    next.validate()?;
    Ok(Json(tags))
}

#[derive(Deserialize)]
#[serde(untagged)]
pub enum TagBatch {
    Rows(Vec<TagDefinition>),
    Edit {
        tags: Vec<TagDefinition>,
        removed: Vec<String>,
        instance: Option<crate::engineering::Instance>,
        revision: Option<String>,
    },
}
pub async fn save_tags_batch(
    Extension(ctx): Extension<crate::packages::BackupContext>,
    Extension(rt): Extension<Runtime>,
    Json(batch): Json<TagBatch>,
) -> Result<Json<Vec<TagDefinition>>, ApiError> {
    let mut state = rt.lock().await?;
    let mut cfg = state.config.clone();
    let (mut tags, removed) = match batch {
        TagBatch::Rows(tags) => (tags, vec![]),
        TagBatch::Edit {
            tags,
            removed,
            instance,
            revision,
        } => {
            if let Some(revision) = revision
                && revision != crate::packages::revision(&rt.package(&state).await?)
            {
                return Err(invalid("确认期间工程发生变更，请重新预览"));
            }
            if let Some(spec) = instance {
                let project = rt.storage.get_project(rt.id).await?;
                if !removed.is_empty() || tags != spec.expand(&project, &cfg)? {
                    return Err(invalid("结构体定义或设备配置已变化，请重新预览"));
                }
            }
            (tags, removed)
        }
    };
    edit_definitions(&rt, &mut cfg.tags, &mut tags, &removed)?;
    check_references(&rt, &state, &cfg).await?;
    cfg.validate()?;
    rt.backup(&mut state, &ctx).await?;
    rt.storage.edit_tags(rt.id, &tags, &removed).await?;
    let running = state.running;
    rt.apply(&mut state, cfg, running, false).await?;
    Ok(Json(tags))
}
pub async fn delete_tag(
    Extension(ctx): Extension<crate::packages::BackupContext>,
    Extension(rt): Extension<Runtime>,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let mut state = rt.lock().await?;
    let mut cfg = state.config.clone();
    if cfg.tags.get(&id).is_some_and(|t| t.scope == "system") {
        return Err(invalid("系统点不可删除"));
    }
    cfg.tags.remove(&id);
    check_references(&rt, &state, &cfg).await?;
    cfg.validate()?;
    rt.backup(&mut state, &ctx).await?;
    rt.storage.delete_tag(rt.id, &id).await?;
    let running = state.running;
    rt.apply(&mut state, cfg, running, false).await?;
    Ok(StatusCode::NO_CONTENT)
}
pub async fn list_tags(Extension(rt): Extension<Runtime>) -> Json<Vec<TagWithSnapshot>> {
    let state = rt.state.read().await;
    Json(
        state
            .config
            .tags
            .values()
            .map(|def| TagWithSnapshot {
                definition: def.clone(),
                current: rt.db.get_point(&def.id),
            })
            .collect(),
    )
}
// The panel body intentionally has no scalar "value". Older servers must reject
// a pulse rather than interpret it as a maintained TRUE.
#[derive(Deserialize)]
#[serde(untagged)]
pub enum WriteBody {
    Panel { command: bool, panel: String },
    Tag(WriteTagRequest),
}

pub async fn write_tag(
    Extension(rt): Extension<Runtime>,
    Extension(user): Extension<User>,
    Path(tag_id): Path<String>,
    Query(mut source): Query<crate::accounts::screens::Source>,
    Json(body): Json<WriteBody>,
) -> Response {
    let req = match body {
        WriteBody::Tag(req) => req,
        WriteBody::Panel { command, panel } => {
            source.panel = Some(panel);
            WriteTagRequest { value: scada_core::TagValue::Bool(command), operator: None }
        }
    };
    if !user.can_write(rt.id, &tag_id) {
        return ApiError(ScadaError::Forbidden("测点未授权".into())).into_response();
    }
    let before = rt.db.get_point(&tag_id);
    let start = tokio::time::Instant::now();
    // Keep the reset and device log alive even when the browser disconnects.
    let outcome = if source.panel.is_some() {
        let (id, value, origin) = (tag_id.clone(), req.value.clone(), source.clone());
        tokio::spawn(async move {
            let result = rt.write(&id, value.clone(), &user, &origin).await;
            let config = origin.panel.as_deref().and_then(|s|serde_json::from_str::<serde_json::Value>(s).ok()).unwrap_or_default();
            let entry = scada_core::AuditLogEntry {
                operator: user.name,
                action: "device_operation".into(),
                target: id.clone(),
                payload: json!({"projectId":rt.id,"tagId":id,"source":origin,"value":value,
                    "start":matches!(value,scada_core::TagValue::Bool(true)) && config[1]==id,
                    "mode":config[0],"pulseMs":config[6],"timeoutMs":config[7],
                    "deviceId":format!("{}/{}",origin.screen_id.unwrap_or_default(),origin.node_id.as_deref().unwrap_or_default()),
                    "elapsedMs":start.elapsed().as_millis() as u64,"feedback":result.as_ref().ok()}),
                success: result.is_ok(),
                message: match &result {
                    Ok(Some(_)) => "反馈已到位".into(),
                    Ok(None) => "写入完成，未监测反馈".into(),
                    Err(e) => e.to_string(),
                },
            };
            if let Err(e) = rt.storage.record_audit(entry).await {
                tracing::error!(%e, "device audit failed");
            }
            result
        }).await.unwrap_or_else(|_| Err(ScadaError::Driver("设备操作中断，请核对现场状态".into())))
    } else {
        rt.write(&tag_id, req.value.clone(), &user, &source).await
    };
    let ms = start.elapsed().as_millis() as u64;
    let trace = json!({"source":source,"before":before.map(|p|p.value),"elapsedMs":ms,"feedback":outcome.as_ref().ok().and_then(|p|p.as_ref()),"writeError":outcome.as_ref().err().map(ToString::to_string)});
    let mut response = match outcome {
        Ok(feedback) => Json(WriteTagResponse {
            tag_id,
            accepted: true,
            value: req.value.clone(),
            ts: Utc::now(),
            feedback,
            elapsed_ms: ms,
        })
        .into_response(),
        Err(err) => ApiError(err).into_response(),
    };
    response
        .extensions_mut()
        .insert(crate::alarms::Trace(trace));
    response.extensions_mut().insert(req.value);
    response
}

#[derive(Deserialize)]
pub struct HistoryQueryParams {
    minutes: Option<i64>,
    limit: Option<i64>,
}

pub async fn query_history(
    Extension(rt): Extension<Runtime>,
    Path(tag_id): Path<String>,
    Query(params): Query<HistoryQueryParams>,
) -> Result<Json<Vec<scada_core::HistoryPoint>>, ApiError> {
    let minutes = params.minutes.unwrap_or(15).clamp(1, 60 * 24 * 30);
    let limit = params.limit.unwrap_or(300).clamp(1, 5000);
    let end = Utc::now();
    let start = end - Duration::minutes(minutes);
    let points = rt
        .storage
        .query_history(rt.id, &tag_id, start, end, limit)
        .await?;
    Ok(Json(points))
}

pub async fn list_screens(
    Extension(rt): Extension<Runtime>,
    Extension(user): Extension<User>,
) -> Result<Json<Vec<Screen>>, ApiError> {
    Ok(Json(
        rt.storage
            .list_screens(rt.id)
            .await?
            .into_iter()
            .filter(|s| s.project_id == rt.id)
            .filter_map(|s| user.project_screen(s))
            .collect(),
    ))
}
async fn owned_screen(rt: &Runtime, id: Uuid) -> Result<Screen, ApiError> {
    let screen = rt.storage.get_screen(id).await?;
    if screen.project_id != rt.id {
        return Err(ScadaError::NotFound("screen".into()).into());
    }
    Ok(screen)
}
pub async fn get_screen(
    Extension(rt): Extension<Runtime>,
    Extension(user): Extension<User>,
    Path(id): Path<Uuid>,
) -> Result<Json<Screen>, ApiError> {
    if !user.screen_visible(rt.id, id) {
        return Err(ScadaError::Forbidden("没有该画面访问权限".into()).into());
    }
    user.project_screen(owned_screen(&rt, id).await?)
        .map(Json)
        .ok_or_else(|| ScadaError::Forbidden("没有该画面访问权限".into()).into())
}

pub async fn create_screen(
    Extension(ctx): Extension<crate::packages::BackupContext>,
    Extension(rt): Extension<Runtime>,
    Json(req): Json<CreateScreenRequest>,
) -> Result<(StatusCode, Json<Screen>), ApiError> {
    owner(&rt, req.project_id)?;
    let mut state = rt.lock().await?;
    rt.backup(&mut state, &ctx).await?;
    let screen = Screen {
        id: Uuid::new_v4(),
        project_id: rt.id,
        name: req.name,
        folder: req
            .folder
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "主画面".into()),
        width: req.width.unwrap_or(1280),
        height: req.height.unwrap_or(760),
        background: req.background.unwrap_or_else(|| "#121212".into()),
        schema_version: 1,
        content: req.content.unwrap_or_else(|| json!({ "nodes": [] })),
        updated_at: Utc::now(),
    };
    let saved = rt.storage.save_screen(screen).await?;
    Ok((StatusCode::CREATED, Json(saved)))
}

pub async fn update_screen(
    Extension(ctx): Extension<crate::packages::BackupContext>,
    Extension(rt): Extension<Runtime>,
    Path(id): Path<Uuid>,
    Json(req): Json<UpdateScreenRequest>,
) -> Result<Response, ApiError> {
    let mut state = rt.lock().await?;
    let existing = owned_screen(&rt, id).await?;
    if req.expected_updated_at.is_some_and(|version| version != existing.updated_at) {
        return Ok((
            StatusCode::CONFLICT,
            Json(json!({
                "code": "screen_version_conflict",
                "error": "画面已被其他编辑更新，未覆盖服务器版本"
            })),
        ).into_response());
    }
    rt.backup(&mut state, &ctx).await?;
    let updated = Screen {
        id,
        project_id: existing.project_id,
        name: req.name,
        folder: req.folder.unwrap_or(existing.folder),
        width: req.width,
        height: req.height,
        background: req.background,
        schema_version: req.schema_version.unwrap_or(existing.schema_version),
        content: req.content,
        updated_at: Utc::now(),
    };
    let saved = rt.storage.save_screen(updated).await?;
    Ok(Json(saved).into_response())
}

pub async fn delete_screen(
    Extension(ctx): Extension<crate::packages::BackupContext>,
    Extension(rt): Extension<Runtime>,
    Path(id): Path<Uuid>,
) -> Result<StatusCode, ApiError> {
    let mut state = rt.lock().await?;
    owned_screen(&rt, id).await?;
    rt.backup(&mut state, &ctx).await?;
    rt.storage.delete_screen(id).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn list_alarm_rules(Extension(rt): Extension<Runtime>) -> Json<Vec<AlarmRule>> {
    Json(rt.alarms.list_rules())
}

pub async fn list_active_alarms(Extension(rt): Extension<Runtime>) -> Json<Vec<AlarmEvent>> {
    Json(rt.alarms.list_active_alarms())
}
pub async fn list_recent_alarms(Extension(rt): Extension<Runtime>) -> Json<Vec<AlarmEvent>> {
    Json(rt.alarms.list_recent_alarms(100))
}

#[derive(Serialize)]
pub struct ArchiveReport {
    #[serde(flatten)]
    delivery: scada_storage::archive::ArchiveStatus,
    #[serde(flatten)]
    maintenance: scada_storage::maintenance::MaintenanceStatus,
}

pub async fn archive_status(
    State(app): State<AppState>,
    Extension(rt): Extension<Runtime>,
) -> Result<Json<ArchiveReport>, ApiError> {
    Ok(Json(ArchiveReport {
        delivery: app.manager.archive.status(rt.id).await?,
        maintenance: rt.maintenance.status(),
    }))
}

pub async fn retry_archive(
    State(app): State<AppState>,
    Extension(rt): Extension<Runtime>,
) -> Result<StatusCode, ApiError> {
    app.manager.archive.retry(rt.id).await?;
    Ok(StatusCode::NO_CONTENT)
}
