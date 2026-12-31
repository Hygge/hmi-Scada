use super::*;
use axum::http::HeaderMap;
use ring::{
    pbkdf2,
    rand::{SecureRandom, SystemRandom},
};
use std::{
    num::NonZeroU32,
    time::{Duration, Instant},
};

const TTL: Duration = Duration::from_secs(8 * 3600);
const ROUNDS: NonZeroU32 = NonZeroU32::new(600_000).unwrap();
#[derive(Clone, Serialize, Deserialize, Default)]
pub(super) struct Password {
    salt: [u8; 16],
    hash: [u8; 32],
}
fn unavailable() -> ApiError {
    ApiError(ScadaError::Storage("密码服务不可用".into()))
}
impl Password {
    pub(super) async fn new(value: String) -> Result<Self, ApiError> {
        if value.trim().chars().count() < 12 || value.len() > 256 {
            return Err(invalid("密码至少 12 个字符，最多 256 字节"));
        }
        tokio::task::spawn_blocking(move || {
            let mut data = Self::default();
            SystemRandom::new()
                .fill(&mut data.salt)
                .map_err(|_| unavailable())?;
            pbkdf2::derive(
                pbkdf2::PBKDF2_HMAC_SHA256,
                ROUNDS,
                &data.salt,
                value.as_bytes(),
                &mut data.hash,
            );
            Ok(data)
        })
        .await
        .map_err(|_| unavailable())?
    }
    async fn verify(self, value: String) -> bool {
        tokio::task::spawn_blocking(move || {
            pbkdf2::verify(
                pbkdf2::PBKDF2_HMAC_SHA256,
                ROUNDS,
                &self.salt,
                value.as_bytes(),
                &self.hash,
            )
            .is_ok()
        })
        .await
        .unwrap_or(false)
    }
}

struct Session {
    name: String,
    key: String,
    revision: Uuid,
    expires: Instant,
}
#[derive(Default)]
pub(super) struct Sessions {
    live: RwLock<HashMap<String, Session>>,
    failures: std::sync::Mutex<HashMap<String, (Instant, u8)>>,
    workers: std::sync::OnceLock<tokio::sync::Semaphore>,
}
impl Sessions {
    pub(super) fn forget(&self, name: &str) {
        self.live.write().unwrap().retain(|_, s| s.name != name);
    }
    pub(super) fn allow(&self, name: &str) -> bool {
        let mut attempts = self.failures.lock().unwrap();
        attempts.retain(|_, (start, _)| start.elapsed() < Duration::from_secs(60));
        if attempts.len() >= 4096 && !attempts.contains_key(name) {
            return false;
        }
        let entry = attempts.entry(name.into()).or_insert((Instant::now(), 0));
        if entry.1 >= 5 {
            return false;
        }
        entry.1 += 1;
        true
    }
}
impl Accounts {
    pub fn issue_session(&self, user: &User) -> Option<String> {
        let users = self.users.read().unwrap();
        let (key, current) = users
            .iter()
            .find(|(_, u)| u.revision == user.revision && u.enabled)?;
        let mut sessions = self.sessions.live.write().unwrap();
        sessions.retain(|_, s| s.expires > Instant::now());
        if sessions.len() >= 4096 {
            return None;
        }
        let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        sessions.insert(
            digest(&token),
            Session {
                name: current.name.clone(),
                key: key.clone(),
                revision: user.revision,
                expires: Instant::now() + TTL,
            },
        );
        Some(token)
    }
    pub fn expires(&self, token: &str) -> Option<Instant> {
        self.sessions
            .live
            .read()
            .unwrap()
            .get(&digest(token))
            .map(|s| s.expires)
    }
    pub(super) fn lookup(&self, token: &str) -> Option<User> {
        let hash = digest(token);
        let users = self.users.read().unwrap();
        let sessions = self.sessions.live.read().unwrap();
        if let Some(session) = sessions.get(&hash) {
            return users
                .get(&session.key)
                .filter(|u| {
                    u.enabled && u.revision == session.revision && session.expires > Instant::now()
                })
                .cloned();
        }
        users.get(&hash).filter(|u| u.enabled).cloned()
    }
}
#[derive(Deserialize)]
pub struct Login {
    username: String,
    password: String,
}
pub async fn login(
    State(app): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<Login>,
) -> Response {
    let name = input.username.trim();
    if name == "admin" && app.local_admin.is_some() {
        return crate::local_login::login(
            State(app),
            headers,
            Json(crate::local_login::Login {
                username: name.into(),
                password: input.password,
            }),
        )
        .await;
    }
    let sessions = &app.accounts.sessions;
    let busy = || {
        (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({"error":"尝试次数过多，请稍后重试"})),
        )
            .into_response()
    };
    let Ok(_permit) = sessions
        .workers
        .get_or_init(|| tokio::sync::Semaphore::new(4))
        .try_acquire()
    else {
        return busy();
    };
    let limited = name.chars().count() > 64 || input.password.len() > 256 || !sessions.allow(name);
    let user = app.accounts.by_name(name);
    if !limited {
        let password = user.as_ref().and_then(|u| u.password.clone());
        let valid = password.unwrap_or_default().verify(input.password).await;
        if let Some(user) = user.filter(|u| u.has_password && valid) {
            let Some(token) = app.accounts.issue_session(&user) else {
                return busy();
            };
            sessions.failures.lock().unwrap().remove(name);
            return (
                [(axum::http::header::CACHE_CONTROL, "no-store")],
                Json(json!({"token":token,"expiresIn":TTL.as_secs()})),
            )
                .into_response();
        }
    }
    let entry = scada_core::AuditLogEntry {
        operator: "未认证".into(),
        action: "session_check".into(),
        target: "/api/session/login".into(),
        payload: json!({"projectId":null,"username":name.chars().take(64).collect::<String>()}),
        success: false,
        message: if limited {
            "登录限流"
        } else {
            "登录失败"
        }
        .into(),
    };
    if let Err(e) = app.storage.record_audit(entry).await {
        tracing::error!(%e,"failed to record login");
    }
    if limited {
        busy()
    } else {
        (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error":"用户名或密码错误"})),
        )
            .into_response()
    }
}
pub async fn logout(State(app): State<AppState>, headers: HeaderMap) -> StatusCode {
    if let Some(token) = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
    {
        app.accounts
            .sessions
            .live
            .write()
            .unwrap()
            .remove(&digest(token));
        app.accounts.updated.send_replace(());
    }
    StatusCode::NO_CONTENT
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Input {
    password: String,
    current_password: Option<String>,
}
pub async fn reset(
    State(app): State<AppState>,
    Extension(actor): Extension<User>,
    Path(name): Path<String>,
    Json(input): Json<Input>,
) -> Reply {
    if actor.name == name {
        return Err(invalid("请使用修改本人密码"));
    }
    let password = Password::new(input.password).await?;
    change(&app, actor, name, Change::Password(password)).await
}
pub async fn own(
    State(app): State<AppState>,
    Extension(actor): Extension<User>,
    Json(input): Json<Input>,
) -> Reply {
    let Some(current) = actor.password.clone() else {
        return Err(invalid("请先由管理员设置密码"));
    };
    if !app.accounts.sessions.allow(&actor.name) {
        return Err(invalid("尝试过多，请稍后重试"));
    }
    let old = input.current_password.unwrap_or_default();
    if old == input.password || old.len() > 256 || !current.verify(old).await {
        return Err(invalid("原密码错误或新旧密码相同"));
    }
    let password = Password::new(input.password).await?;
    let name = actor.name.clone();
    let result = change(&app, actor, name.clone(), Change::Password(password)).await?;
    app.accounts.sessions.failures.lock().unwrap().remove(&name);
    Ok(result)
}
pub async fn revoke(
    State(app): State<AppState>,
    Extension(actor): Extension<User>,
    Path(name): Path<String>,
) -> Reply {
    change(&app, actor, name, Change::Revoke).await
}
