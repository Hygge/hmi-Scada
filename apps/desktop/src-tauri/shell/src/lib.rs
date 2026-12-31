mod engine;
mod session;

use serde::Serialize;
use std::{env, path::PathBuf, process::Command, sync::Mutex};
use tauri::{Manager, State};
use uuid::Uuid;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Product {
    Studio,
    Runtime,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopInfo {
    mode: &'static str,
    embedded_server_url: Option<String>,
    embedded_token: Option<String>,
    remote_server_url: Option<String>,
    project_id: Option<Uuid>,
    screen_id: Option<Uuid>,
    display: bool,
    interval: Option<u32>,
    version: &'static str,
}

struct Desktop {
    product: Product,
    data_dir: PathBuf,
    connection: Mutex<Option<engine::Connection>>,
    target: Option<String>,
}

fn flag<T: std::str::FromStr>(name: &str) -> Option<T> {
    let mut args = env::args_os().skip(1);
    args.find(|arg| arg == name)?;
    args.next()?.to_str()?.parse().ok()
}

// A stopped or starting installation must not cause a second set of drivers to start.
#[cfg(windows)]
fn server_installed() -> bool {
    use windows_sys::Win32::{
        Foundation::{ERROR_SERVICE_DOES_NOT_EXIST, GetLastError},
        System::Services::{
            CloseServiceHandle, OpenSCManagerW, OpenServiceW, SC_MANAGER_CONNECT,
            SERVICE_QUERY_STATUS,
        },
    };
    // SAFETY: the fixed name is UTF-16 and nul terminated. Close each acquired handle once.
    unsafe {
        let manager = OpenSCManagerW(std::ptr::null(), std::ptr::null(), SC_MANAGER_CONNECT);
        if manager.is_null() {
            return true;
        }
        let service = OpenServiceW(
            manager,
            windows_sys::core::w!("ScadaServer"),
            SERVICE_QUERY_STATUS,
        );
        let installed = !service.is_null() || GetLastError() != ERROR_SERVICE_DOES_NOT_EXIST;
        if !service.is_null() {
            CloseServiceHandle(service);
        }
        CloseServiceHandle(manager);
        installed
    }
}

#[cfg(not(windows))]
fn server_installed() -> bool {
    false
}

#[tauri::command]
async fn get_desktop_info(
    state: State<'_, Desktop>,
    custom: bool,
    ignore_launch: Option<bool>,
) -> Result<DesktopInfo, String> {
    let runtime = state.product == Product::Runtime && !ignore_launch.unwrap_or(false);
    let target = state.target.as_deref().filter(|_| runtime);
    let mode = env::var("SCADA_DESKTOP_MODE").unwrap_or_default();
    let automatic = target.is_none() && !custom;
    let service = automatic && (mode == "service" || (mode != "remote" && server_installed()));
    let local = target == Some("local") || (automatic && !service && mode != "remote");
    let mut info = DesktopInfo {
        mode: if local { "standalone" } else { "remote" },
        embedded_server_url: None,
        embedded_token: None,
        remote_server_url: None,
        project_id: if runtime { flag("--project-id") } else { None },
        screen_id: if runtime { flag("--screen-id") } else { None },
        display: runtime && env::args_os().any(|arg| arg == "--display"),
        interval: if runtime { flag("--interval") } else { None },
        version: env!("CARGO_PKG_VERSION"),
    };
    let mut connection = state.connection.lock().map_err(|_| "本机服务状态异常")?;
    if local {
        if connection.is_none() {
            *connection = Some(
                engine::connect(&state.data_dir, state.product)
                    .map_err(|e| format!("本机引擎连接失败：{e:#}"))?,
            );
        }
        if let Some(c) = connection.as_ref() {
            info.embedded_server_url = Some(c.url.clone());
            info.embedded_token = c.token.clone();
        }
    } else {
        *connection = None;
        info.remote_server_url = if service {
            Some("http://127.0.0.1:8080".into())
        } else {
            target.map(str::to_owned)
        };
    }
    Ok(info)
}

fn runtime_executable() -> Result<PathBuf, String> {
    if let Some(exe) = env::var_os("SCADA_RUNTIME_EXE") {
        let exe = PathBuf::from(exe);
        return if exe.is_absolute() && exe.is_file() {
            Ok(exe)
        } else {
            Err("请检查 SCADA_RUNTIME_EXE，需指向 Runtime 可执行文件的绝对路径".into())
        };
    }
    let exe = env::current_exe().map_err(|e| e.to_string())?;
    let bin = format!("scada-runtime{}", env::consts::EXE_SUFFIX);
    let mut candidates = vec![exe.with_file_name(&bin)];
    #[cfg(windows)]
    if let Some(parent) = exe.parent().and_then(|dir| dir.parent()) {
        candidates.push(parent.join("SCADA Runtime").join(&bin));
    }
    #[cfg(target_os = "macos")]
    if let Some(parent) = exe.ancestors().nth(4) {
        candidates.push(parent.join("SCADA Runtime.app/Contents/MacOS/scada-runtime"));
    }
    candidates
        .into_iter()
        .find(|p| p.is_file())
        .ok_or_else(|| "未找到 SCADA Runtime，请安装 Runtime 或配置 SCADA_RUNTIME_EXE。".into())
}

#[tauri::command]
fn launch_runtime(
    state: State<'_, Desktop>,
    project_id: Uuid,
    screen_id: Option<Uuid>,
    server: String,
) -> Result<(), String> {
    if state.product != Product::Studio {
        return Err("仅 Studio 可以启动独立监控".into());
    }
    let connection = state.connection.lock().map_err(|_| "本机服务状态异常")?;
    let target = if let Some(c) = connection.as_ref() {
        if c.url != server {
            return Err("服务地址已更改，请重新登录".into());
        }
        "local".to_string()
    } else {
        let url = tauri::Url::parse(&server).map_err(|_| "远程服务地址无效")?;
        if !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err("远程地址不能包含凭据、查询参数或片段".into());
        }
        server
    };
    let mut cmd = Command::new(runtime_executable()?);
    cmd.arg("--project-id")
        .arg(project_id.to_string())
        .env("SCADA_LAUNCH_TARGET", target);
    if let Some(screen) = screen_id {
        cmd.arg("--screen-id").arg(screen.to_string());
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动 SCADA Runtime：{e}"))?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[tauri::command]
fn toggle_kiosk(window: tauri::WebviewWindow) -> Result<bool, String> {
    let next = !window.is_fullscreen().map_err(|e| e.to_string())?;
    window.set_fullscreen(next).map_err(|e| e.to_string())?;
    Ok(next)
}

pub fn run(product: Product, context: impl FnOnce() -> tauri::Context<tauri::Wry>) {
    if engine::is_engine() {
        if let Err(e) = engine::serve() {
            eprintln!("{e:#}");
            std::process::exit(1);
        }
        return;
    }
    let _ = dotenvy::dotenv();
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .try_init();

    tauri::Builder::default()
        .setup(move |app| {
            // The original Studio directory stays the single source of local project data.
            let data_dir = match env::var_os("SCADA_DATA_DIR") {
                Some(path) => PathBuf::from(path),
                None => app.path().local_data_dir()?.join("com.scada.studio"),
            };
            let target = if product == Product::Runtime {
                env::var("SCADA_LAUNCH_TARGET").ok()
            } else {
                None
            };
            app.manage(Desktop {
                product,
                data_dir,
                connection: Mutex::new(None),
                target,
            });
            if product == Product::Runtime && env::args_os().any(|arg| arg == "--fullscreen") {
                if let Some(window) = app.get_webview_window("main") {
                    window.set_fullscreen(true)?;
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_desktop_info,
            launch_runtime,
            toggle_kiosk
        ])
        .run(context())
        .expect("SCADA desktop failed to start");
}
