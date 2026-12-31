use crate::{Product, session};
use anyhow::{Context, Result, bail, ensure};
use scada_server::{ServerConfig, spawn_embedded};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File, TryLockError},
    io,
    net::SocketAddr,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

const SESSION: &str = "session.bin";
const ENGINE: &str = "--scada-engine";

#[derive(Serialize, Deserialize)]
struct Session {
    address: SocketAddr,
    studio: Option<String>,
    runtime: Option<String>,
    settings: [u8; 32],
}

pub struct Connection {
    pub url: String,
    pub token: Option<String>,
    // OS locks also disappear when a desktop client crashes.
    _lease: File,
}

fn file(dir: &Path, name: &str) -> io::Result<File> {
    File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join(name))
}

fn available(file: &File) -> io::Result<bool> {
    match file.try_lock() {
        Ok(()) => Ok(true),
        Err(TryLockError::WouldBlock) => Ok(false),
        Err(TryLockError::Error(err)) => Err(err),
    }
}

fn clear(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

fn config(data_dir: &Path) -> ServerConfig {
    let mut cfg = ServerConfig::from_env();
    cfg.bind_addr = std::env::var("SCADA_DESKTOP_BIND").unwrap_or_else(|_| "127.0.0.1:0".into());
    cfg.data_dir = data_dir.to_owned();
    cfg.static_dir = None;
    cfg
}

fn fingerprint(cfg: &ServerConfig) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let settings = (
        &cfg.bind_addr,
        &cfg.storage_mode,
        &cfg.database_url,
        &cfg.users,
        &cfg.local_admin,
    );
    Sha256::digest(serde_json::to_vec(&settings).unwrap()).into()
}

pub fn connect(data_dir: &Path, product: Product) -> Result<Connection> {
    let dir = data_dir.join(".desktop");
    fs::create_dir_all(&dir)?;
    let gate = file(&dir, "startup.lock")?;
    gate.lock()?;
    let lease = file(&dir, "clients.lock")?;
    lease.lock_shared()?;
    let owner = file(&dir, "engine.lock")?;
    let path = dir.join(SESSION);
    if available(&owner)? {
        clear(&path)?;
        drop(owner);
        let mut cmd = Command::new(std::env::current_exe()?);
        cmd.arg(ENGINE)
            .env("SCADA_DATA_DIR", data_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        let mut child = cmd.spawn().context("无法启动本机采集引擎")?;
        let start = Instant::now();
        while !path.exists() {
            if let Some(status) = child.try_wait()? {
                bail!("本机引擎启动失败 ({status})，请检查端口、数据库、账号及数据目录权限");
            }
            ensure!(
                start.elapsed() < Duration::from_secs(60),
                "等待本机引擎启动超时"
            );
            thread::sleep(Duration::from_millis(75));
        }
        thread::spawn(move || {
            let _ = child.wait();
        });
    }
    let session: Session = serde_json::from_slice(&session::read(&path)?)?;
    ensure!(
        session.settings == fingerprint(&config(data_dir)),
        "本机引擎正在使用不同的存储、账号或端口配置，请统一配置或关闭两个程序后再试"
    );
    let mut addr = session.address;
    if addr.ip().is_unspecified() {
        addr.set_ip(if addr.is_ipv4() {
            std::net::Ipv4Addr::LOCALHOST.into()
        } else {
            std::net::Ipv6Addr::LOCALHOST.into()
        });
    }
    Ok(Connection {
        url: format!("http://{addr}"),
        token: match product {
            Product::Studio => session.studio,
            Product::Runtime => session.runtime,
        },
        _lease: lease,
    })
}

pub fn is_engine() -> bool {
    std::env::args_os().nth(1).is_some_and(|arg| arg == ENGINE)
}

// Either executable can host the headless process. The launch gate serializes discovery
// with shutdown. The owner lock is taken before opening storage or creating any drivers.
pub fn serve() -> Result<()> {
    let data_dir = PathBuf::from(std::env::var_os("SCADA_DATA_DIR").context("缺少数据目录")?);
    let dir = data_dir.join(".desktop");
    let owner = file(&dir, "engine.lock")?;
    ensure!(available(&owner)?, "本机引擎已启动");
    let clients = file(&dir, "clients.lock")?;
    ensure!(!available(&clients)?, "没有桌面客户端");
    let mut cfg = config(&data_dir);
    let settings = fingerprint(&cfg);
    let studio = cfg.local_token()?;
    let runtime = studio.as_ref().map(|_| Uuid::new_v4().simple().to_string());
    if let (Some(admin), Some(operator)) = (&studio, &runtime) {
        cfg.users = Some(
            serde_json::json!([
                {"name":"local","role":"admin","token":admin},
                {"name":"local-runtime","role":"operator","token":operator}
            ])
            .to_string(),
        );
    }
    let rt = tokio::runtime::Runtime::new()?;
    let (address, task) = rt.block_on(spawn_embedded(cfg))?;
    let path = dir.join(SESSION);
    let pending = dir.join("session.tmp");
    clear(&pending)?;
    session::write(
        &pending,
        serde_json::to_vec(&Session {
            address,
            studio,
            runtime,
            settings,
        })?,
    )?;
    fs::rename(pending, &path)?;
    loop {
        thread::sleep(Duration::from_secs(1));
        let gate = file(&dir, "startup.lock")?;
        if !available(&gate)? {
            continue;
        }
        if task.is_finished() || available(&clients)? {
            clear(&path)?;
            task.abort();
            rt.shutdown_timeout(Duration::from_secs(4));
            drop(clients);
            drop(owner);
            return Ok(());
        }
    }
}
