//! Elevated installation helper used by the Windows installer.
use anyhow::{Context, Result, ensure};
use std::{
    ffi::OsString,
    fs, io,
    io::Write,
    os::windows::ffi::OsStringExt,
    path::{Path, PathBuf},
    process::Command,
    ptr,
    time::{Duration, Instant},
};
use windows_sys::{
    Win32::{
        Foundation::ERROR_SERVICE_DOES_NOT_EXIST,
        System::{Services::*, SystemInformation::GetSystemDirectoryW},
    },
    core::w,
};

const NAME: &str = "ScadaServer";
const ACCOUNT: &str = r"NT SERVICE\ScadaServer";

fn tool(name: &str) -> Result<Command> {
    let mut buf = [0; 32768];
    // SAFETY: the buffer has the advertised number of UTF-16 elements.
    let len = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    ensure!(
        len > 0 && len < buf.len(),
        "cannot locate Windows system tools"
    );
    Ok(Command::new(
        PathBuf::from(OsString::from_wide(&buf[..len])).join(name),
    ))
}

fn sc(action: &str, args: &[&str]) -> Result<()> {
    let status = tool("sc.exe")?.args([action, NAME]).args(args).status()?;
    ensure!(status.success(), "sc.exe {action} failed ({status})");
    Ok(())
}

fn state() -> Result<Option<u32>> {
    // SAFETY: no pointers escape this function. Each successfully opened handle is closed once.
    unsafe {
        let manager = OpenSCManagerW(ptr::null(), ptr::null(), SC_MANAGER_CONNECT);
        if manager.is_null() {
            return Err(io::Error::last_os_error().into());
        }
        let service = OpenServiceW(manager, w!("ScadaServer"), SERVICE_QUERY_STATUS);
        let error = io::Error::last_os_error();
        CloseServiceHandle(manager);
        if service.is_null() {
            if error.raw_os_error() == Some(ERROR_SERVICE_DOES_NOT_EXIST as i32) {
                return Ok(None);
            }
            return Err(error.into());
        }
        let mut status = SERVICE_STATUS::default();
        let success = QueryServiceStatus(service, &mut status);
        let error = io::Error::last_os_error();
        CloseServiceHandle(service);
        if success == 0 {
            return Err(error.into());
        }
        Ok(Some(status.dwCurrentState))
    }
}

fn wait_for(expected: u32, seconds: u64) -> Result<()> {
    let start = Instant::now();
    loop {
        let current = state()?.context("service disappeared")?;
        if current == expected {
            return Ok(());
        }
        ensure!(
            current != SERVICE_STOPPED && start.elapsed().as_secs() < seconds,
            "unexpected service state {current}, inspect private/data/server.log"
        );
        std::thread::sleep(Duration::from_millis(300));
    }
}

fn secure(path: &Path, access: &str) -> Result<()> {
    let status = tool("icacls.exe")?
        .arg(path)
        .args([
            "/inheritance:r",
            "/grant:r",
            "*S-1-5-18:(OI)(CI)F",
            "*S-1-5-32-544:(OI)(CI)F",
            &format!("{ACCOUNT}:(OI)(CI){access}"),
        ])
        .status()?;
    ensure!(
        status.success(),
        "cannot set permissions on {}",
        path.display()
    );
    Ok(())
}

fn init_settings(file: &Path) -> Result<()> {
    if file.try_exists()? {
        return Ok(());
    }
    let settings = serde_json::json!({
        "bind": "127.0.0.1:8080",
        "users": [
            {"name":"service-admin", "role":"admin", "token":uuid::Uuid::new_v4().simple().to_string()},
            {"name":"service-operator", "role":"operator", "token":uuid::Uuid::new_v4().simple().to_string()}
        ]
    });
    let mut out = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(file)?;
    out.write_all(&serde_json::to_vec_pretty(&settings)?)?;
    out.sync_all()?;
    Ok(())
}

pub fn install() -> Result<()> {
    let exe = std::env::current_exe()?;
    let private = exe
        .parent()
        .context("missing install directory")?
        .join("private");
    let file = private.join("server.json");
    let data = private.join("data");
    ensure!(state()?.is_none(), "ScadaServer already exists");
    let bin = format!(r#""{}" --service "{}""#, exe.display(), file.display());
    sc(
        "create",
        &[
            "binPath=",
            &bin,
            "start=",
            "demand",
            "obj=",
            ACCOUNT,
            "DisplayName=",
            "SCADA Server",
        ],
    )?;
    let result = (|| -> Result<()> {
        sc("sidtype", &["unrestricted"])?;
        fs::create_dir_all(&private)?;
        secure(&private, "RX")?;
        fs::create_dir_all(&data)?;
        secure(&data, "M")?;
        init_settings(&file)?;
        sc(
            "description",
            &["SCADA acquisition, alarms, automation and history"],
        )?;
        sc("start", &[])?;
        wait_for(SERVICE_RUNNING, 75)?;
        sc(
            "failure",
            &[
                "reset=",
                "86400",
                "actions=",
                "restart/10000/restart/30000/restart/60000",
            ],
        )?;
        sc("failureflag", &["1"])?;
        sc("config", &["start=", "auto"])?;
        Ok(())
    })();
    if result.is_err() {
        let _ = uninstall();
    }
    result
}

pub fn uninstall() -> Result<()> {
    let Some(current) = state()? else {
        return Ok(());
    };
    if current != SERVICE_STOPPED {
        if current != SERVICE_STOP_PENDING {
            sc("stop", &[])?;
        }
        wait_for(SERVICE_STOPPED, 25)?;
    }
    sc("delete", &[])
}

#[cfg(test)]
mod tests {
    #[test]
    fn new_accounts_are_distinct_and_reinstall_preserves_configuration() {
        let file = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        super::init_settings(&file).unwrap();
        let bytes = std::fs::read(&file).unwrap();
        let cfg: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(cfg["bind"], "127.0.0.1:8080");
        assert_ne!(cfg["users"][0]["token"], cfg["users"][1]["token"]);
        super::init_settings(&file).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), bytes);
        std::fs::remove_file(file).unwrap();
    }
}
