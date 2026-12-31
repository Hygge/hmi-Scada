use crate::{
    AppState,
    api::ApiError,
    auth::User,
    runtime::{Config, ProjectRuntime, RunState},
    validation,
};
use axum::{
    Extension, Json,
    extract::{Path, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use chrono::Utc;
use scada_core::{ScadaError, Screen, history::HistoryPolicy};
use scada_storage::{ProjectPackage as Package, VersionInfo};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::Arc};
use uuid::Uuid;

type Runtime = Arc<ProjectRuntime>;
fn invalid(s: impl Into<String>) -> ApiError {
    ApiError(ScadaError::Validation(s.into()))
}

fn config(d: &Package) -> Config {
    Config {
        devices: d
            .devices
            .iter()
            .map(|v| (v.id.clone(), v.clone()))
            .collect(),
        tags: d.tags.iter().map(|v| (v.id.clone(), v.clone())).collect(),
    }
}

// Compare configuration only. Driver state and save timestamps can change on their own.
pub(crate) fn revision(data: &Package) -> String {
    let mut content = json!(data);
    if let Some(project) = content["project"].as_object_mut() {
        for key in ["status", "updatedAt", "createdAt"] {
            project.remove(key);
        }
    }
    if let Some(screens) = content["screens"].as_array_mut() {
        for screen in screens {
            if let Some(map) = screen.as_object_mut() {
                map.remove("updatedAt");
            }
        }
    }
    content.sort_all_objects();
    let mut hash = Sha256::new();
    serde_json::to_writer(&mut hash, &content).expect("serializing a JSON value");
    format!("{:x}", hash.finalize())
}

#[derive(Clone)]
pub struct BackupContext {
    pub actor: String,
    pub version: Arc<std::sync::OnceLock<Uuid>>,
}

fn traced(response: impl IntoResponse, payload: Value) -> Response {
    let mut res = response.into_response();
    res.extensions_mut().insert(crate::alarms::Trace(payload));
    res
}
fn conflict() -> Response {
    (
        StatusCode::CONFLICT,
        Json(json!({"error":"工程配置已变更，请刷新版本列表，核对最新配置后再操作"})),
    )
        .into_response()
}

impl ProjectRuntime {
    async fn read_config(&self) -> Result<tokio::sync::RwLockReadGuard<'_, RunState>, ScadaError> {
        let state = self.state.read().await;
        if state.deleted {
            return Err(ScadaError::NotFound("工程已删除".into()));
        }
        Ok(state)
    }
    pub(crate) async fn package(&self, state: &RunState) -> Result<Package, ScadaError> {
        let mut screens = self.storage.list_screens(self.id).await?;
        screens.sort_by_key(|s| s.id);
        let mut rules = self.alarms.list_rules();
        // A maintenance suppression belongs to the live site, not a portable configuration.
        for r in &mut rules {
            r.suppression = None;
        }
        let mut project = self.storage.get_project(self.id).await?;
        if let Some(settings) = project.settings.as_object_mut() {
            settings.remove("alarmGroupHolds");
        }
        Ok(Package {
            format_version: 1,
            project,
            devices: state.config.devices.values().cloned().collect(),
            tags: state.config.tags.values().cloned().collect(),
            alarm_rules: rules,
            screens,
        })
    }
    async fn capture(
        &self,
        data: &Package,
        kind: &str,
        note: String,
        author: &str,
        revision: String,
    ) -> Result<VersionInfo, ScadaError> {
        // The project write lock serializes release numbers, including after restart.
        let release_no = if kind == "release" {
            let mut max = 0;
            for v in self
                .storage
                .versions(self.id)
                .await?
                .iter()
                .rev()
                .filter(|v| v.kind == "release")
            {
                max = v.release_no.unwrap_or(max + 1).max(max);
            }
            Some(max + 1)
        } else {
            None
        };
        let meta = VersionInfo {
            revision: Some(revision),
            release_no,
            id: Uuid::new_v4(),
            kind: kind.into(),
            note,
            author: author.into(),
            created_at: Utc::now(),
        };
        self.storage.save_version(&meta, data).await?;
        Ok(meta)
    }
    pub async fn backup(
        &self,
        state: &mut RunState,
        ctx: &BackupContext,
    ) -> Result<(), ScadaError> {
        if state
            .last_backup
            .is_none_or(|t| t.elapsed().as_secs() >= 900)
        {
            let data = self.package(state).await?;
            let meta = self
                .capture(
                    &data,
                    "auto",
                    "编辑前自动备份".into(),
                    &ctx.actor,
                    revision(&data),
                )
                .await?;
            let _ = ctx.version.set(meta.id);
            state.last_backup = Some(tokio::time::Instant::now());
        }
        Ok(())
    }
}

pub async fn export(Extension(rt): Extension<Runtime>) -> Result<Response, ApiError> {
    let state = rt.read_config().await?;
    let data = rt.package(&state).await?;
    drop(state);
    Ok(traced(
        Json(&data),
        json!({"revision":revision(&data),"projectName":data.project.name,"formatVersion":data.format_version}),
    ))
}

#[derive(Deserialize)]
pub struct Draft {
    screen: Option<Screen>,
}
pub async fn validate(
    Extension(rt): Extension<Runtime>,
    Json(draft): Json<Draft>,
) -> Result<Response, ApiError> {
    let state = rt.read_config().await?;
    let mut d = rt.package(&state).await?;
    let is_draft = draft.screen.is_some();
    if let Some(screen) = draft.screen {
        let saved = d
            .screens
            .iter_mut()
            .find(|s| s.id == screen.id)
            .ok_or_else(|| invalid("当前画面已删除，请刷新工程"))?;
        *saved = screen;
    }
    drop(state);
    let report = validation::check(&d, &config(&d));
    Ok(traced(
        Json(&report),
        json!({"draft":is_draft,"errors":report.errors,"warnings":report.warnings,"revision":report.revision}),
    ))
}

#[derive(Deserialize)]
pub struct Label {
    #[serde(rename = "expectedRevision")]
    expected_revision: Option<String>,
    kind: String,
    note: String,
}
pub async fn create(
    Extension(rt): Extension<Runtime>,
    Extension(user): Extension<User>,
    Json(label): Json<Label>,
) -> Result<Response, ApiError> {
    let note = label.note.trim();
    if !matches!(label.kind.as_str(), "manual" | "release")
        || note.is_empty()
        || note.chars().count() > 160
    {
        return Err(invalid("请选择版本类型并填写 1–160 字的说明"));
    }
    let state = rt.lock().await?;
    let data = rt.package(&state).await?;
    let (rev, warnings) = if label.kind == "release" {
        let report = validation::check(&data, &config(&data));
        if label
            .expected_revision
            .as_ref()
            .is_some_and(|r| r != &report.revision)
        {
            return Ok(conflict());
        }
        report.ensure_valid()?;
        (report.revision, Some(report.warnings))
    } else {
        (revision(&data), None)
    };
    let meta = rt
        .capture(&data, &label.kind, note.into(), &user.name, rev)
        .await?;
    Ok(traced(
        Json(&meta),
        json!({"versionId":meta.id,"kind":meta.kind,"releaseNo":meta.release_no,"note":meta.note,"revision":meta.revision,"warnings":warnings}),
    ))
}

#[derive(Deserialize)]
pub struct Overview {
    #[serde(default)]
    overview: bool,
}

pub async fn list(
    Extension(rt): Extension<Runtime>,
    Query(q): Query<Overview>,
) -> Result<Response, ApiError> {
    let state = rt.read_config().await?;
    let mut versions = rt.storage.versions(rt.id).await?;
    let mut number = 0;
    for meta in versions.iter_mut().rev().filter(|v| v.kind == "release") {
        number = meta.release_no.unwrap_or(number + 1);
        meta.release_no = Some(number);
    }
    if !q.overview {
        return Ok(Json(versions).into_response());
    }
    let data = rt.package(&state).await?;
    drop(state);
    Ok(Json(json!({"versions":versions,"revision":revision(&data),"running":data.project.status=="running"})).into_response())
}

pub async fn snapshot(
    Extension(rt): Extension<Runtime>,
    Path((_, id)): Path<(Uuid, Uuid)>,
) -> Result<Response, ApiError> {
    let data = rt.storage.version(rt.id, id).await?;
    Ok(traced(
        Json(&data),
        json!({"versionId":id,"revision":revision(&data)}),
    ))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreOptions {
    expected_revision: Option<String>,
}
pub async fn restore(
    Extension(rt): Extension<Runtime>,
    Extension(user): Extension<User>,
    Path((_, id)): Path<(Uuid, Uuid)>,
    Query(options): Query<RestoreOptions>,
    Extension(ctx): Extension<BackupContext>,
) -> Result<Response, ApiError> {
    let mut state = rt.lock().await?;
    if state.running {
        return Err(invalid("请先停止工程采集，再回滚版本"));
    }
    if !crate::engineering::group_holds(&rt.storage.get_project(rt.id).await?.settings).is_empty() {
        return Err(invalid("请先解除整组抑制再回滚工程"));
    }
    let mut d = rt.storage.version(rt.id, id).await?;
    if let Some(settings) = d.project.settings.as_object_mut() {
        settings.remove("alarmGroupHolds");
    }
    if d.project.id != rt.id {
        return Err(invalid("版本归属不匹配"));
    }
    let cfg = config(&d);
    validation::check(&d, &cfg).ensure_valid()?;
    let policy = HistoryPolicy::parse(&d.project.settings)?;
    let previous = rt.package(&state).await?;
    let rev = revision(&previous);
    if options
        .expected_revision
        .as_ref()
        .is_some_and(|expected| expected != &rev)
    {
        return Ok(conflict());
    }
    let backup = rt
        .capture(
            &previous,
            "restore",
            format!("回滚前备份 · 目标 {}", id),
            &user.name,
            rev,
        )
        .await?;
    let _ = ctx.version.set(backup.id);
    let target_revision = revision(&d);
    d.project.status = "stopped".into();
    crate::automation::disarm(&mut d.project.settings);
    d.project.updated_at = Utc::now();
    for r in &mut d.alarm_rules {
        r.suppression = rt
            .alarms
            .rule(&r.id)
            .filter(|old| old.tag_id == r.tag_id)
            .and_then(|old| old.suppression);
    }
    let plans = crate::engineering::alarm_plans(&d.project.settings, &cfg)?;
    rt.storage.install_package(&d).await?;
    rt.alarms.set_groups(plans);
    let ids: std::collections::HashSet<_> = d.alarm_rules.iter().map(|r| r.id.as_str()).collect();
    for old in rt.alarms.list_rules() {
        if !ids.contains(old.id.as_str()) {
            rt.alarms.remove_rule(&old.id);
        }
    }
    for r in d.alarm_rules {
        rt.alarms.upsert_rule(r);
    }
    rt.set_policy(&mut state, policy).await;
    state.scripts = Arc::new(crate::automation::parse(&d.project.settings, &cfg)?);
    rt.apply(&mut state, cfg, false, false).await?;
    tracing::info!(project=%rt.id,version=%id,backup=%backup.id,"restored configuration");
    Ok(traced(
        Json(d.project),
        json!({"versionId":id,"backupVersionId":backup.id,"revision":target_revision,"previousRevision":backup.revision}),
    ))
}

fn remap(v: &mut Value, ids: &HashMap<String, String>) {
    match v {
        Value::Object(map) => {
            for (key, val) in map {
                if matches!(
                    key.as_str(),
                    "startPageId" | "targetScreenId" | "screenId" | "targetPageId"
                ) {
                    if let Some(new) = val.as_str().and_then(|s| ids.get(s)) {
                        *val = json!(new);
                    }
                } else {
                    remap(val, ids);
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                remap(item, ids);
            }
        }
        _ => {}
    }
}
fn rekey(d: &mut Package, name: String) {
    if let Some(settings) = d.project.settings.as_object_mut() {
        settings.remove("alarmGroupHolds");
    }
    let id = Uuid::new_v4();
    let now = Utc::now();
    d.project.id = id;
    d.project.name = name;
    d.project.status = "stopped".into();
    d.project.created_at = now;
    d.project.updated_at = now;
    let mut ids = HashMap::new();
    for s in &mut d.screens {
        let new = Uuid::new_v4();
        ids.insert(s.id.to_string(), new.to_string());
        s.id = new;
        s.project_id = id;
        s.updated_at = now;
    }
    remap(&mut d.project.settings, &ids);
    for s in &mut d.screens {
        remap(&mut s.content, &ids);
    }
    for v in &mut d.devices {
        v.project_id = Some(id);
    }
    for t in &mut d.tags {
        t.project_id = Some(id);
    }
    for r in &mut d.alarm_rules {
        r.project_id = Some(id);
        r.suppression = None;
    }
}

#[derive(Deserialize)]
pub struct ImportRequest {
    package: Value,
    preview: bool,
    name: Option<String>,
}
pub async fn import(
    State(app): State<AppState>,
    Json(req): Json<ImportRequest>,
) -> Result<Response, ApiError> {
    if req.package.get("formatVersion").is_none() {
        return Err(invalid(
            "旧版文件缺少设备、点表和报警规则，请从源工程重新导出完整工程包",
        ));
    }
    let mut d: Package =
        serde_json::from_value(req.package).map_err(|e| invalid(format!("工程包格式错误：{e}")))?;
    let report = validation::check(&d, &config(&d));
    if req.preview {
        let mut response =
            Json(json!({"name":d.project.name,"group":d.project.group_name,"report":report}))
                .into_response();
        response
            .extensions_mut()
            .insert(crate::alarms::Trace(json!({"preview":true})));
        return Ok(response);
    }
    report.ensure_valid()?;
    let name = req
        .name
        .unwrap_or(d.project.name.clone())
        .trim()
        .to_string();
    if name.is_empty() {
        return Err(invalid("请输入工程名称"));
    }
    let _guard = app.imports.lock().await;
    if app
        .storage
        .list_projects()
        .await?
        .iter()
        .any(|p| p.name.trim() == name && p.group_name == d.project.group_name)
    {
        return Err(invalid("该分组已有同名工程，请更换名称"));
    }
    let source = d.project.id;
    rekey(&mut d, name);
    crate::automation::disarm(&mut d.project.settings);
    app.manager
        .import(app.storage.clone(), &d, config(&d))
        .await?;
    let mut res = (StatusCode::CREATED, Json(&d.project)).into_response();
    res.extensions_mut().insert(d.project.id);
    res.extensions_mut().insert(crate::alarms::Trace(json!({"sourceProjectId":source,"projectName":d.project.name,"revision":revision(&d),"warnings":report.warnings})));
    Ok(res)
}
