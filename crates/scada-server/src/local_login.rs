//! Optional password entry point for a loopback-only development server.
use crate::AppState;
use axum::{
    Json,
    extract::State,
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use ring::pbkdf2;
use serde::Deserialize;
use serde_json::json;
use std::{
    num::NonZeroU32,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

pub struct LocalAdmin {
    verifier: [u8; 48],
    token: String,
    attempts: Mutex<(u8, Instant)>,
}

impl LocalAdmin {
    pub fn new(encoded: &str) -> anyhow::Result<Self> {
        anyhow::ensure!(
            encoded.len() == 96 && encoded.bytes().all(|b| b.is_ascii_hexdigit()),
            "invalid SCADA_LOCAL_ADMIN verifier"
        );
        let mut verifier = [0u8; 48];
        for (i, byte) in verifier.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&encoded[2 * i..2 * i + 2], 16)?;
        }
        Ok(Self {
            verifier,
            token: uuid::Uuid::new_v4().simple().to_string(),
            attempts: Mutex::new((0, Instant::now())),
        })
    }

    pub fn users(&self) -> String {
        json!([{"name":"admin","role":"admin","token":self.token}]).to_string()
    }

    async fn verify(&self, input: Login) -> Result<bool, StatusCode> {
        let mut attempts = self
            .attempts
            .try_lock()
            .map_err(|_| StatusCode::TOO_MANY_REQUESTS)?;
        if attempts.1.elapsed() >= Duration::from_secs(60) {
            *attempts = (0, Instant::now());
        }
        if attempts.0 >= 5 {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        attempts.0 += 1;
        let verifier = self.verifier;
        let ok = tokio::task::spawn_blocking(move || {
            input.password.len() <= 256
                && pbkdf2::verify(
                    pbkdf2::PBKDF2_HMAC_SHA256,
                    NonZeroU32::new(600_000).unwrap(),
                    &verifier[..16],
                    input.password.as_bytes(),
                    &verifier[16..],
                )
                .is_ok()
                && input.username == "admin"
        })
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        if ok {
            attempts.0 = 0;
        }
        Ok(ok)
    }
}

#[derive(Deserialize)]
pub struct Login {
    pub username: String,
    pub password: String,
}

fn local(headers: &HeaderMap) -> bool {
    let host = headers
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .and_then(|s| s.parse::<axum::http::uri::Authority>().ok());
    host.is_some_and(|h| matches!(h.host(), "localhost" | "127.0.0.1" | "[::1]"))
        && !headers.contains_key("forwarded")
        && !headers.contains_key("x-forwarded-for")
}

pub async fn available(State(state): State<AppState>, headers: HeaderMap) -> impl IntoResponse {
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"enabled":state.local_admin.is_some() && local(&headers)})),
    )
}

pub async fn login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<Login>,
) -> Response {
    let Some(admin) = state.local_admin.filter(|_| local(&headers)) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let status = match admin.verify(input).await {
        Ok(true) => {
            let Some(token) = state
                .accounts
                .by_name("admin")
                .and_then(|user| state.accounts.issue_session(&user))
            else {
                return StatusCode::SERVICE_UNAVAILABLE.into_response();
            };
            return (
                [(header::CACHE_CONTROL, "no-store")],
                Json(json!({"token":token,"expiresIn":28800})),
            )
                .into_response();
        }
        Ok(false) => StatusCode::UNAUTHORIZED,
        Err(status) => status,
    };
    let entry = scada_core::AuditLogEntry {
        operator: "未认证".into(),
        action: "session_check".into(),
        target: "/api/session/password".into(),
        payload: json!({"projectId":null}),
        success: false,
        message: status.to_string(),
    };
    if let Err(err) = state.storage.record_audit(entry).await {
        tracing::error!(%err,"failed to persist password audit");
    }
    let message = if status == StatusCode::TOO_MANY_REQUESTS {
        "尝试次数过多，请稍后重试"
    } else {
        "用户名或密码错误"
    };
    (status, Json(json!({"error":message}))).into_response()
}
