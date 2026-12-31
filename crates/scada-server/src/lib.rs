mod accounts;
pub mod acquisition;
mod alarms;
mod api;
mod audits;
mod auth;
mod automation;
mod confirmation;
mod connections;
mod engineering;
mod group_alarms;
mod local_login;
mod packages;
mod panel;
mod recipes;
mod runtime;
mod script_refs;
mod tag_tools;
#[cfg(test)]
mod tests;
mod trends;
mod validation;
pub mod ws;

use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::AtomicUsize;

use axum::Router;
use axum::routing::{delete, get, post, put};
use chrono::{DateTime, Utc};
use scada_storage::{Storage, init_storage};
use tower_http::cors::{Any, CorsLayer};
use tower_http::services::{ServeDir, ServeFile};
use tracing::{info, warn};

#[derive(Clone)]
pub struct AppState {
    imports: Arc<tokio::sync::Mutex<()>>,
    history_reads: Arc<tokio::sync::Semaphore>,
    pub storage: Arc<dyn Storage>,
    manager: Arc<runtime::ProjectRuntimeManager>,
    accounts: Arc<accounts::Accounts>,
    local_admin: Option<Arc<local_login::LocalAdmin>>,
    confirmations: Arc<confirmation::Confirmations>,
    pub started_at: DateTime<Utc>,
    pub active_ws: Arc<AtomicUsize>,
}

#[derive(Clone)]
pub struct ServerConfig {
    pub bind_addr: String,
    pub storage_mode: String,
    pub data_dir: std::path::PathBuf,
    pub database_url: Option<String>,
    pub static_dir: Option<String>,
    pub users: Option<String>,
    pub local_admin: Option<String>,
}

impl ServerConfig {
    pub fn local_token(&mut self) -> anyhow::Result<Option<String>> {
        if self.users.is_some() {
            return Ok(None);
        }
        anyhow::ensure!(
            self.bind_addr.parse::<SocketAddr>()?.ip().is_loopback(),
            "SCADA_USERS is required for network access"
        );
        if self.local_admin.is_some() {
            return Ok(None);
        }
        let token = uuid::Uuid::new_v4().simple().to_string();
        self.users =
            Some(serde_json::json!([{"name":"local","role":"admin","token":token}]).to_string());
        Ok(Some(token))
    }

    pub fn from_env() -> Self {
        Self {
            bind_addr: std::env::var("SCADA_BIND_ADDR").unwrap_or_else(|_| "127.0.0.1:8080".into()),
            storage_mode: std::env::var("SCADA_STORAGE_MODE").unwrap_or_else(|_| "auto".into()),
            database_url: std::env::var("DATABASE_URL")
                .ok()
                .filter(|v| !v.trim().is_empty()),
            data_dir: std::env::var_os("SCADA_DATA_DIR")
                .map(Into::into)
                .unwrap_or_else(|| "./data".into()),
            static_dir: std::env::var("SCADA_STATIC_DIR").ok(),
            users: std::env::var("SCADA_USERS").ok(),
            local_admin: std::env::var("SCADA_LOCAL_ADMIN").ok(),
        }
    }
}

pub async fn build_app(config: &ServerConfig) -> anyhow::Result<Router> {
    Ok(prepare(config).await?.0)
}

async fn prepare(
    config: &ServerConfig,
) -> anyhow::Result<(Router, Arc<runtime::ProjectRuntimeManager>)> {
    let (users, local_admin) = if let Some(users) = &config.users {
        (users.clone(), None)
    } else {
        anyhow::ensure!(
            config.bind_addr.parse::<SocketAddr>()?.ip().is_loopback(),
            "password login requires loopback"
        );
        let verifier = config
            .local_admin
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("no authentication configured"))?;
        let admin = Arc::new(local_login::LocalAdmin::new(verifier)?);
        (admin.users(), Some(admin))
    };
    let accounts = Arc::new(accounts::Accounts::parse(&users)?);
    let storage = init_storage(
        &config.storage_mode,
        config.database_url.as_deref(),
        &config.data_dir,
    )
    .await?;
    accounts.load(storage.accounts().await?)?;
    let archive = scada_storage::Archive::open(storage.clone(), &config.data_dir).await?;
    let manager = Arc::new(
        runtime::ProjectRuntimeManager::load(
            config.data_dir.join("opcua"),
            storage.clone(),
            archive,
            accounts.clone(),
        )
        .await?,
    );
    let state = AppState {
        imports: Default::default(),
        // Leave SQLite pool slots for ingestion and controls during large reads.
        history_reads: Arc::new(tokio::sync::Semaphore::new(2)),
        storage,
        manager,
        accounts,
        local_admin,
        confirmations: Default::default(),
        started_at: Utc::now(),
        active_ws: Arc::new(AtomicUsize::new(0)),
    };

    let origins = std::env::var("SCADA_CORS_ORIGINS").unwrap_or_else(|_| {
        [
            "http://tauri.localhost",
            "https://tauri.localhost",
            "tauri://localhost",
            "http://localhost:5173",
            "http://127.0.0.1:5173",
            "http://localhost:5174",
            "http://127.0.0.1:5174",
        ]
        .join(",")
    });
    let origins = origins
        .split(',')
        .map(str::trim)
        .filter(|x| !x.is_empty() && *x != "*")
        .map(str::parse)
        .collect::<Result<Vec<_>, _>>()?;
    let manager = state.manager.clone();
    let mut app = Router::new()
        .route("/api/session", get(auth::session))
        .route("/api/session/logout", post(accounts::passwords::logout))
        .route(
            "/api/session/change-password",
            post(accounts::passwords::own),
        )
        .route(
            "/api/security/users/{name}/password",
            post(accounts::passwords::reset),
        )
        .route(
            "/api/security/users/{name}/revoke",
            post(accounts::passwords::revoke),
        )
        .route(
            "/api/security/roles",
            get(accounts::roles::list).post(accounts::roles::create),
        )
        .route(
            "/api/security/roles/{name}",
            axum::routing::put(accounts::roles::update).delete(accounts::roles::remove),
        )
        .route("/api/recipes/{id}/preview", get(recipes::preview))
        .route(
            "/api/recipes/runs",
            get(recipes::list).post(recipes::submit),
        )
        .route("/api/automation/status", get(automation::status))
        .route("/api/automation/debug", post(automation::manual))
        .route("/api/automation/run", post(automation::manual))
        .route("/api/projects/{id}/{action}", post(api::lifecycle))
        .route(
            "/api/projects/import",
            post(packages::import).layer(axum::extract::DefaultBodyLimit::max(64 * 1024 * 1024)),
        )
        .route("/api/projects/{id}/package", get(packages::export))
        .route(
            "/api/projects/{id}/validate",
            post(packages::validate).layer(axum::extract::DefaultBodyLimit::max(64 * 1024 * 1024)),
        )
        .route(
            "/api/projects/{id}/versions",
            get(packages::list).post(packages::create),
        )
        .route(
            "/api/projects/{id}/versions/{version}",
            get(packages::snapshot),
        )
        .route(
            "/api/projects/{id}/versions/{version}/restore",
            post(packages::restore),
        )
        .route("/api/health", get(api::health))
        .route("/api/history/details", post(trends::details))
        .route("/api/history/backfill", post(trends::backfill))
        .route("/api/archive/usage", get(trends::usage))
        .route("/api/history/query", post(trends::query))
        .route("/api/history/export", post(trends::export))
        .route("/api/archive/status", get(api::archive_status))
        .route("/api/archive/retry", post(api::retry_archive))
        .route(
            "/api/projects",
            get(api::list_projects).post(api::create_project),
        )
        .route(
            "/api/projects/{id}",
            get(api::get_project)
                .put(api::update_project)
                .delete(api::delete_project),
        )
        .route(
            "/api/devices",
            get(api::list_devices).post(api::save_device),
        )
        .route("/api/opcua/{operation}", post(api::opcua))
        .route("/api/devices/{id}", delete(api::delete_device))
        .route(
            "/api/devices/{id}/diagnostics",
            get(connections::diagnostics),
        )
        .route(
            "/api/devices/{id}/offline-alarm",
            put(connections::update_policy),
        )
        .route(
            "/api/drivers",
            get(|| async { axum::Json(scada_driver::DRIVERS) }),
        )
        .route("/api/serial-ports", get(api::serial_ports))
        .route("/api/device-diagnostics", get(connections::overview))
        .route("/api/device-events", get(connections::events))
        .route("/api/tags", get(api::list_tags).post(api::save_tag))
        .route("/api/processing/preview", post(api::preview_processing))
        .route("/api/calculations/preview", post(api::preview_calculation))
        .route("/api/tags/structure-preview", post(api::structure_preview))
        .route(
            "/api/structures/preview",
            post(engineering::linkage::preview),
        )
        .route("/api/structures/apply", post(engineering::linkage::apply))
        .route("/api/tags/{id}/snapshot", get(acquisition::snapshot))
        .route("/api/tags/{id}/sample", post(acquisition::sample_once))
        .route("/api/tags/group", post(tag_tools::group))
        .route("/api/tags/inspect", post(tag_tools::inspect))
        .route("/api/tags/rename", post(tag_tools::rename))
        .route("/api/tags/batch", put(api::save_tags_batch))
        .route("/api/tags/{id}", delete(api::delete_tag))
        .route("/api/tags/{id}/references", get(api::tag_references))
        .route("/api/tags/{id}/dependencies", get(api::tag_dependencies))
        .route("/api/tags/{id}/write", post(api::write_tag))
        .route("/api/tags/{id}/history", get(api::query_history))
        .route(
            "/api/alarm-rules",
            get(api::list_alarm_rules).post(alarms::save_rule),
        )
        .route("/api/alarm-rules/{id}", delete(alarms::delete_rule))
        .route("/api/alarm-rules/{id}/suppress", post(alarms::suppress))
        .route("/api/alarm-rules/{id}/release", post(alarms::release))
        .route(
            "/api/alarm-groups/suppression",
            post(group_alarms::suppress),
        )
        .route("/api/alarm-groups/analysis", get(group_alarms::analysis))
        .route("/api/alarm-groups/storms", get(group_alarms::storms))
        .route("/api/alarms/history", get(alarms::history))
        .route("/api/alarms/active", get(api::list_active_alarms))
        .route("/api/alarms/recent", get(api::list_recent_alarms))
        .route("/api/alarms/{id}/ack", post(alarms::ack))
        .route("/api/audits", get(audits::list))
        .route("/api/audits/export", get(audits::export))
        .route("/api/security/audits", get(audits::list))
        .route("/api/security/audits/export", get(audits::export))
        .route(
            "/api/security/users",
            get(accounts::list).post(accounts::create),
        )
        .route(
            "/api/security/users/{name}",
            put(accounts::update).delete(accounts::remove),
        )
        .route("/api/security/users/{name}/rotate", post(accounts::rotate))
        .route(
            "/api/screens",
            get(api::list_screens).post(api::create_screen),
        )
        .route(
            "/api/screens/{id}",
            get(api::get_screen)
                .put(api::update_screen)
                .delete(api::delete_screen),
        )
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            auth::authorize,
        ))
        .route(
            "/api/session/password",
            get(local_login::available).post(local_login::login),
        )
        .route(
            "/api/session/login",
            post(accounts::passwords::login).layer(axum::extract::DefaultBodyLimit::max(4096)),
        )
        .route("/ws", get(ws::ws_handler))
        .layer(
            CorsLayer::new()
                .allow_origin(tower_http::cors::AllowOrigin::list(origins))
                .allow_methods(Any)
                .allow_headers(Any),
        )
        .with_state(state);

    if let Some(ref static_dir) = config.static_dir {
        let index_file = format!("{static_dir}/index.html");
        info!(%static_dir, "serving frontend SPA static assets");
        app = app.fallback_service(
            ServeDir::new(static_dir).not_found_service(ServeFile::new(index_file)),
        );
    }

    Ok((app, manager))
}

/// Console and SCM hosts take the same per-directory lease as the desktop engine.
/// Keep it alive until after the runtime has stopped all its worker threads.
pub fn lock_engine(config: &ServerConfig) -> anyhow::Result<std::fs::File> {
    let dir = config.data_dir.join(".desktop");
    std::fs::create_dir_all(&dir)?;
    let file = std::fs::File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join("engine.lock"))?;
    file.try_lock().map_err(|e| {
        anyhow::anyhow!(
            "cannot acquire engine lock for {}: {e}",
            config.data_dir.display()
        )
    })?;
    Ok(file)
}

pub async fn serve_until(
    config: ServerConfig,
    ready: impl FnOnce(SocketAddr) -> anyhow::Result<()>,
    shutdown: impl Future<Output = ()>,
) -> anyhow::Result<()> {
    use tokio::time::{Duration, timeout};
    let addr: SocketAddr = config.bind_addr.parse()?;
    let listener = tokio::net::TcpListener::bind(addr).await?;
    let bound = listener.local_addr()?;
    let (app, manager) = timeout(Duration::from_secs(60), prepare(&config)).await??;
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let http = axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = stopped.await;
        })
        .into_future();
    tokio::pin!(http);
    ready(bound)?;
    info!(%bound, "SCADA Server ready");
    tokio::select! {
        result = &mut http => {
            result?;
            anyhow::bail!("HTTP server exited unexpectedly");
        },
        _ = shutdown => {}
    }
    info!("stopping acquisition");
    let _ = stop.send(());
    if timeout(Duration::from_secs(3), http).await.is_err() {
        warn!("HTTP drain timed out");
    }
    timeout(Duration::from_secs(10), manager.shutdown()).await??;
    info!("acquisition stopped, local archive queue committed");
    Ok(())
}

pub async fn serve(mut config: ServerConfig) -> anyhow::Result<()> {
    let _lease = lock_engine(&config)?;
    if let Some(token) = config.local_token()? {
        eprintln!("Local SCADA access token (valid until exit): {token}");
    }
    serve_until(config, |_| Ok(()), async {
        let _ = tokio::signal::ctrl_c().await;
    })
    .await
}

/// 供 Tauri 2 单机版内嵌调用：绑定指定本地地址并返回实际监听地址与后台句柄
pub async fn spawn_embedded(
    config: ServerConfig,
) -> anyhow::Result<(SocketAddr, tokio::task::JoinHandle<()>)> {
    let addr: SocketAddr = config.bind_addr.parse()?;
    let listener = tokio::net::TcpListener::bind(addr).await?;
    let local_addr = listener.local_addr()?;
    let app = build_app(&config).await?;
    info!(%local_addr, "Embedded SCADA Rust server started for desktop shell");
    let handle = tokio::spawn(async move {
        if let Err(err) = axum::serve(listener, app).await {
            warn!(%err, "embedded SCADA server stopped with error");
        }
    });
    Ok((local_addr, handle))
}
