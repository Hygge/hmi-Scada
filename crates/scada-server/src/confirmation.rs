use axum::{
    Json,
    body::{Body, to_bytes},
    extract::Request,
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::Mutex};
use tokio::time::{Duration, Instant};
use uuid::Uuid;

#[derive(PartialEq)]
struct Intent {
    revision: Uuid,
    method: Method,
    uri: String,
    body: [u8; 32],
}
#[derive(Default)]
pub struct Confirmations(Mutex<HashMap<Uuid, (Instant, Intent)>>);

pub fn critical(method: &Method, route: &str) -> bool {
    *method == Method::DELETE
        || (*method == Method::PUT && route == "/api/projects/{id}")
        || matches!(
            route,
            "/api/projects/{id}/{action}"
                | "/api/projects/{id}/versions"
                | "/api/projects/{id}/versions/{version}/restore"
                | "/api/recipes/runs"
                | "/api/automation/run"
                | "/api/tags/{id}/write"
                | "/api/history/backfill"
                | "/api/tags/batch"
                | "/api/tags/rename"
                | "/api/tags/group"
                | "/api/devices/{id}/offline-alarm"
                | "/api/structures/apply"
                | "/api/alarm-groups/suppression"
                | "/api/alarm-rules/{id}/suppress"
                | "/api/alarm-rules/{id}/release"
        )
        || route.starts_with("/api/security/users")
        || route.starts_with("/api/security/roles")
}

impl Confirmations {
    pub async fn verify(
        &self,
        req: &mut Request,
        revision: Uuid,
        route: &str,
    ) -> Result<bool, Response> {
        let bytes = to_bytes(std::mem::take(req.body_mut()), 2 * 1024 * 1024)
            .await
            .map_err(|_| {
                (
                    StatusCode::PAYLOAD_TOO_LARGE,
                    Json(json!({"error":"操作内容超过限制"})),
                )
                    .into_response()
            })?;
        let intent = Intent {
            revision,
            method: req.method().clone(),
            uri: req.uri().to_string(),
            body: Sha256::digest(&bytes).into(),
        };
        *req.body_mut() = Body::from(bytes.clone());
        if route == "/api/projects/{id}/versions"
            && serde_json::from_slice::<serde_json::Value>(&bytes)
                .is_ok_and(|v| v["kind"] != "release")
        {
            return Ok(false);
        }
        // Ordinary project metadata edits need no extra prompt. A status change is a lifecycle operation.
        if route == "/api/projects/{id}"
            && req.method() == Method::PUT
            && serde_json::from_slice::<serde_json::Value>(&bytes).is_ok_and(|v| {
                v["status"].is_null()
                    && !v["settings"]["scripts"]
                        .as_array()
                        .is_some_and(|rows| rows.iter().any(|s| s["enabled"] == true))
            })
        {
            return Ok(false);
        }
        let mut pending = self.0.lock().unwrap();
        let now = Instant::now();
        pending.retain(|_, (deadline, _)| *deadline > now);
        if let Some(key) = req.headers().get("x-scada-confirm") {
            let entry = key
                .to_str()
                .ok()
                .and_then(|v| v.parse::<Uuid>().ok())
                .and_then(|id| pending.remove(&id));
            if entry.is_some_and(|(_, saved)| saved == intent) {
                return Ok(true);
            }
            return Err((
                StatusCode::CONFLICT,
                Json(json!({"error":"确认已失效或操作内容变更，请重新操作"})),
            )
                .into_response());
        }
        if pending.len() >= 4096
            || pending
                .values()
                .filter(|(_, i)| i.revision == revision)
                .count()
                >= 128
        {
            return Err((
                StatusCode::TOO_MANY_REQUESTS,
                Json(json!({"error":"待确认操作过多，请稍后重试"})),
            )
                .into_response());
        }
        let key = Uuid::new_v4();
        pending.insert(key, (now + Duration::from_secs(60), intent));
        Err((
            StatusCode::PRECONDITION_REQUIRED,
            Json(json!({"error":"关键操作需要二次确认","confirmation":key,"expiresIn":60})),
        )
            .into_response())
    }
}
