use anyhow::{Context, Result, ensure};
use scada_server::ServerConfig;
use serde::Deserialize;
use std::{
    fs::{self, File},
    io::{self, Write},
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Settings {
    bind: SocketAddr,
    users: Vec<serde_json::Value>,
    database_url: Option<String>,
}

fn read_config(path: &Path, data_dir: PathBuf) -> Result<ServerConfig> {
    let file = fs::read_to_string(path).context("read server.json")?;
    let cfg: Settings = serde_json::from_str(file.trim_start_matches('\u{feff}')).map_err(|e| {
        anyhow::anyhow!(
            "invalid server.json at line {}, column {}",
            e.line(),
            e.column()
        )
    })?;
    ensure!(!cfg.users.is_empty(), "service accounts are required");
    ensure!(cfg.bind.port() != 0, "service requires a fixed port");
    if let Some(url) = &cfg.database_url {
        ensure!(
            url.starts_with("postgres://") || url.starts_with("postgresql://"),
            "invalid PostgreSQL URL"
        );
    }
    Ok(ServerConfig {
        local_admin: None,
        users: Some(serde_json::to_string(&cfg.users)?),
        bind_addr: cfg.bind.to_string(),
        storage_mode: if cfg.database_url.is_some() {
            "postgres"
        } else {
            "sqlite"
        }
        .into(),
        data_dir,
        database_url: cfg.database_url,
        static_dir: None,
    })
}

// Limit the two log files even when a disconnected driver retries indefinitely.
struct Log {
    path: PathBuf,
    file: File,
    bytes: u64,
}

impl Log {
    fn open(path: PathBuf) -> io::Result<Self> {
        let file = File::options().create(true).append(true).open(&path)?;
        let bytes = file.metadata()?.len();
        Ok(Self { path, file, bytes })
    }
}

impl Write for Log {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if self.bytes >= 8 * 1024 * 1024 {
            fs::rename(&self.path, self.path.with_extension("log.1"))?;
            *self = Self::open(self.path.clone())?;
        }
        let wrote = self.file.write(buf)?;
        self.bytes += wrote as u64;
        Ok(wrote)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

pub fn run(
    path: PathBuf,
    ready: impl FnOnce(SocketAddr) -> Result<()>,
    shutdown: impl Future<Output = ()>,
) -> Result<()> {
    ensure!(path.is_absolute(), "configuration path must be absolute");
    let data = path
        .parent()
        .context("missing service directory")?
        .join("data");
    fs::create_dir_all(&data)?;
    let log = Log::open(data.join("server.log"))?;
    tracing_subscriber::fmt()
        .with_ansi(false)
        .with_writer(Mutex::new(log))
        .init();
    let result = (|| -> Result<()> {
        let config = read_config(&path, data)?;
        let _lease = scada_server::lock_engine(&config)?;
        let runtime = tokio::runtime::Runtime::new()?;
        let result = runtime.block_on(scada_server::serve_until(config, ready, shutdown));
        runtime.shutdown_timeout(Duration::from_secs(3));
        result
    })();
    if let Err(e) = &result {
        tracing::error!(error = %e, "SCADA Server terminated");
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_temporary_service_credentials_or_dynamic_port() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("server.json");
        for invalid in [
            r#"{"bind":"127.0.0.1:8080"}"#,
            r#"{"bind":"127.0.0.1:8080","users":[]}"#,
            r#"{"bind":"127.0.0.1:0","users":[{}]}"#,
        ] {
            fs::write(&path, invalid).unwrap();
            assert!(read_config(&path, dir.clone()).is_err());
        }
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
