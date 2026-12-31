use crate::AppState;
pub use crate::accounts::{Role, User};
use axum::{
    Json, RequestExt,
    extract::{MatchedPath, Path, Query, Request, State},
    http::{Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
};
use scada_core::AuditLogEntry;
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Scope {
    project_id: Option<Uuid>,
}

fn error(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({"error":message}))).into_response()
}

pub async fn authorize(State(state): State<AppState>, mut req: Request, next: Next) -> Response {
    let Some(user) = req
        .headers()
        .get("authorization")
        .and_then(|h| h.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .and_then(|token| state.accounts.authenticate(token))
    else {
        if req.uri().path() == "/api/session" {
            let entry = AuditLogEntry {
                operator: "未认证".into(),
                action: "session_check".into(),
                target: "/api/session".into(),
                payload: json!({"projectId":null}),
                success: false,
                message: "401 Unauthorized".into(),
            };
            if let Err(err) = state.storage.record_audit(entry).await {
                tracing::error!(%err,"failed to persist session audit");
            }
        }
        return error(StatusCode::UNAUTHORIZED, "请提供有效的个人访问令牌");
    };
    let path = req.uri().path().to_owned();
    let route = req
        .extensions()
        .get::<MatchedPath>()
        .map(|p| p.as_str())
        .unwrap_or("")
        .to_owned();
    let method = req.method().clone();
    let history_read = method == Method::POST
        && matches!(
            route.as_str(),
            "/api/history/details" | "/api/history/query" | "/api/history/export"
        );
    let mutation = method != Method::GET && method != Method::HEAD && !history_read;
    use crate::accounts::roles::Permission;
    let personal = matches!(
        route.as_str(),
        "/api/session/logout" | "/api/session/change-password"
    );
    let permission = match route.as_str() {
        "/api/tags/{id}/write" => user.has(Permission::Write),
        "/api/alarms/{id}/ack" => user.has(Permission::Acknowledge),
        "/api/recipes/runs" => user.has(Permission::Recipe) && user.has(Permission::Write),
        "/api/projects/{id}/{action}" => user.has(Permission::Lifecycle),
        "/api/screens" | "/api/screens/{id}" => user.has(Permission::Screens),
        "/api/alarm-rules"
        | "/api/alarm-rules/{id}"
        | "/api/alarm-rules/{id}/suppress"
        | "/api/alarm-rules/{id}/release"
        | "/api/alarm-groups/suppression" => user.has(Permission::AlarmRules),
        _ => false,
    };
    let security = route.starts_with("/api/security/");
    let package = route.ends_with("/package") || route.contains("/versions");
    let exporting = route.ends_with("/audits/export")
        || (package && !mutation && !route.ends_with("/versions"));
    let global = personal
        || security
        || matches!(
            route.as_str(),
            "/api/projects" | "/api/projects/import" | "/api/health" | "/api/session"
        );
    let project = if route.starts_with("/api/projects/{id}") {
        path.split('/').nth(3).and_then(|v| v.parse::<Uuid>().ok())
    } else if global {
        None
    } else {
        let Ok(Query(scope)) = Query::<Scope>::try_from_uri(req.uri()) else {
            return error(StatusCode::BAD_REQUEST, "invalid projectId");
        };
        scope.project_id
    };
    if !global && project.is_none() {
        return error(StatusCode::BAD_REQUEST, "projectId is required");
    }
    let tag = if route == "/api/tags/{id}/write" {
        req.extract_parts::<Path<String>>()
            .await
            .ok()
            .map(|Path(id)| id)
    } else {
        None
    };
    // A filtered document cannot be edited or safely exported as a complete project.
    let restricted = project.is_some_and(|id| user.restricted(id));
    let screen_scope = !restricted
        || (!package && (!mutation || (permission && !route.starts_with("/api/screens"))));
    let allowed = screen_scope
        && (!package
            || user.role == Role::Admin
            || (!mutation && route.ends_with("/package") && user.has(Permission::Export)))
        && (!security || user.security_admin())
        && (route != "/api/tags/{id}/write"
            || tag
                .as_ref()
                .is_some_and(|id| project.is_some_and(|p| user.can_write(p, id))))
        && project.is_none_or(|id| user.permits(id))
        && (!mutation || user.role == Role::Admin || permission || personal)
        && !(mutation && global && !personal && user.projects.is_some());
    // Link failed and forbidden requests as well as successful changes.
    let rule_id = if mutation && route.starts_with("/api/alarm-rules/{id}") {
        req.extract_parts::<Path<String>>()
            .await
            .ok()
            .map(|Path(id)| id)
    } else {
        None
    };
    let actor = user.name.clone();
    let backup = crate::packages::BackupContext {
        actor: actor.clone(),
        version: Default::default(),
    };
    if mutation {
        req.extensions_mut().insert(backup.clone());
    }
    let mut confirmed = false;
    let mut rejected = None;
    if allowed && mutation && crate::confirmation::critical(&method, &route) {
        match state
            .confirmations
            .verify(&mut req, user.revision, &route)
            .await
        {
            Ok(value) => confirmed = value,
            Err(mut response) if response.status() == StatusCode::PRECONDITION_REQUIRED => {
                response
                    .headers_mut()
                    .insert("cache-control", "no-store".parse().unwrap());
                return response;
            }
            Err(response) => rejected = Some(response),
        }
    }
    // Receiving a request body can outlive a token or policy change.
    if confirmed
        && !req
            .headers()
            .get("authorization")
            .and_then(|h| h.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .and_then(|t| state.accounts.authenticate(t))
            .is_some_and(|current| current.revision == user.revision)
    {
        rejected = Some(error(StatusCode::FORBIDDEN, "账号权限已变更，请重新登录"));
        confirmed = false;
    }
    let role = user.role;
    req.extensions_mut().insert(user);
    let audit = state.storage.clone();
    let mut res = if let Some(response) = rejected {
        response
    } else if !allowed {
        error(StatusCode::FORBIDDEN, "没有该工程或操作的权限")
    } else if let Some(id) = project {
        match state.manager.get(id).await {
            Ok(runtime) => {
                req.extensions_mut().insert(runtime);
                next.run(req).await
            }
            Err(_) => error(StatusCode::NOT_FOUND, "project not found"),
        }
    } else {
        next.run(req).await
    };
    if personal || security || package || exporting || route == "/api/session" {
        res.headers_mut()
            .insert("cache-control", "no-store".parse().unwrap());
    }
    if mutation
        || exporting
        || (security && !allowed)
        || route == "/api/session"
        || (route == "/api/screens/{id}" && res.status() == StatusCode::FORBIDDEN)
    {
        let mut payload = json!({"projectId":project,"role":role,"confirmed":confirmed});
        if let Some(id) = backup.version.get() {
            payload["backupVersionId"] = json!(id);
        }
        if route.contains("/versions/{version}") {
            payload["versionId"] =
                json!(path.split('/').nth(5).and_then(|s| s.parse::<Uuid>().ok()));
        }
        if let Some(id) = tag {
            payload["tagId"] = json!(id);
        }
        if let Some(id) = rule_id {
            payload["ruleId"] = json!(id);
        }
        if let Some(value) = res.extensions_mut().remove::<scada_core::TagValue>() {
            payload["value"] = json!(value);
        }
        if let Some(id) = res.extensions_mut().remove::<Uuid>() {
            payload["projectId"] = json!(id);
        }
        if let Some(crate::alarms::Trace(fields)) =
            res.extensions_mut().remove::<crate::alarms::Trace>()
        {
            if let Some(fields) = fields.as_object() {
                payload.as_object_mut().unwrap().extend(fields.clone());
            }
        }
        if route == "/api/alarms/{id}/ack" {
            payload["eventId"] = json!(path.split('/').nth(3).and_then(|s| s.parse::<Uuid>().ok()));
        }
        let action = match route.as_str() {
            "/api/session" => "session_check".into(),
            "/api/session/logout" => "logout".into(),
            "/api/session/change-password" => "change_password".into(),
            "/api/security/users/{name}/password" => "reset_password".into(),
            "/api/security/users/{name}/revoke" => "revoke_user".into(),
            "/api/security/roles" => "create_role".into(),
            "/api/security/roles/{name}" if method == Method::DELETE => "delete_role".into(),
            "/api/security/roles/{name}" => "update_role".into(),
            "/api/audits/export" | "/api/security/audits/export" => "export_audit".into(),
            "/api/security/users" if method == Method::POST => "create_user".into(),
            "/api/security/users/{name}" if method == Method::PUT => "update_user".into(),
            "/api/security/users/{name}" if method == Method::DELETE => "delete_user".into(),
            "/api/security/users/{name}/rotate" => "rotate_token".into(),
            "/api/projects/{id}/{action}" => {
                format!("project_{}", path.rsplit('/').next().unwrap_or_default())
            }
            "/api/projects/import" if payload["preview"] == true => "project_import_preview".into(),
            "/api/projects/import" => "project_import".into(),
            "/api/projects/{id}/package" => "project_export".into(),
            "/api/projects/{id}/validate" => "project_validate".into(),
            "/api/projects/{id}/versions/{version}" => "project_version_export".into(),
            "/api/projects/{id}/versions" if confirmed || payload["kind"] == "release" => {
                "project_release".into()
            }
            "/api/projects/{id}/versions" => "project_version".into(),
            "/api/projects/{id}/versions/{version}/restore" => "project_restore".into(),
            "/api/devices/{id}/offline-alarm" => "device_offline_policy".into(),
            "/api/structures/apply" => "apply_structure".into(),
            "/api/structures/preview" => "preview_structure".into(),
            "/api/history/backfill" => "history_backfill".into(),
            "/api/alarm-groups/suppression" => "alarm_group_suppression".into(),
            "/api/alarm-rules" => "save_alarm_rule".into(),
            "/api/alarm-rules/{id}" => "delete_alarm_rule".into(),
            "/api/alarm-rules/{id}/suppress" => "suppress_alarm".into(),
            "/api/alarm-rules/{id}/release" => "release_alarm".into(),
            "/api/automation/debug" => "script_debug".into(),
            "/api/recipes/runs" => "recipe_submit".into(),
            "/api/automation/run" => "script_run".into(),
            "/api/tags/rename" => "rename_tag".into(),
            "/api/tags/group" => "change_tag_group".into(),
            "/api/tags/inspect" => "inspect_tags".into(),
            "/api/tags/{id}/write" => "write_tag".into(),
            "/api/alarms/{id}/ack" => "ack_alarm".into(),
            _ => format!("{method} {route}"),
        };
        let failed = payload["executionSuccess"] == false;
        let entry = AuditLogEntry {
            operator: actor,
            action,
            target: path,
            payload,
            success: res.status().is_success() && !failed,
            message: if failed {
                "脚本执行失败".into()
            } else {
                res.status().to_string()
            },
        };
        if let Err(err) = audit.record_audit(entry).await {
            tracing::error!(%err,"failed to persist operation audit");
        }
    }
    res
}

pub async fn session(axum::Extension(user): axum::Extension<User>) -> Json<User> {
    Json(user)
}
