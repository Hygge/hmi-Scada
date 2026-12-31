//! One own-process service per executable. The SCM callback only signals the
//! runtime. All status transitions and cleanup happen on the service thread.
use std::{ffi::c_void, io, path::PathBuf, ptr, sync::OnceLock};
use tokio::sync::Notify;
use windows_sys::{
    Win32::{
        Foundation::{ERROR_CALL_NOT_IMPLEMENTED, ERROR_SERVICE_SPECIFIC_ERROR},
        System::Services::*,
    },
    core::w,
};

static CONFIG: OnceLock<PathBuf> = OnceLock::new();
static STOP: Notify = Notify::const_new();

pub fn dispatch(path: PathBuf) -> anyhow::Result<()> {
    CONFIG
        .set(path)
        .map_err(|_| anyhow::anyhow!("SCM already initialized"))?;
    let table = [
        SERVICE_TABLE_ENTRYW {
            lpServiceName: w!("ScadaServer").cast_mut(),
            lpServiceProc: Some(service_main),
        },
        SERVICE_TABLE_ENTRYW::default(),
    ];
    // SAFETY: The table ends in a null entry and lives until the dispatcher returns.
    if unsafe { StartServiceCtrlDispatcherW(table.as_ptr()) } == 0 {
        return Err(io::Error::last_os_error().into());
    }
    Ok(())
}

unsafe extern "system" fn control(code: u32, _: u32, _: *mut c_void, _: *mut c_void) -> u32 {
    match code {
        SERVICE_CONTROL_STOP | SERVICE_CONTROL_SHUTDOWN => STOP.notify_one(),
        SERVICE_CONTROL_INTERROGATE => {}
        _ => return ERROR_CALL_NOT_IMPLEMENTED,
    }
    0
}

struct Reporter(SERVICE_STATUS_HANDLE);

impl Reporter {
    fn report(&self, state: u32, wait_ms: u32, failed: bool) -> io::Result<()> {
        let status = SERVICE_STATUS {
            dwServiceType: SERVICE_WIN32_OWN_PROCESS,
            dwCurrentState: state,
            dwControlsAccepted: if state == SERVICE_RUNNING {
                SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN
            } else {
                0
            },
            dwWin32ExitCode: if failed {
                ERROR_SERVICE_SPECIFIC_ERROR
            } else {
                0
            },
            dwServiceSpecificExitCode: u32::from(failed),
            dwCheckPoint: u32::from(wait_ms > 0),
            dwWaitHint: wait_ms,
        };
        // SAFETY: the handle was returned by RegisterServiceCtrlHandlerExW.
        // STOPPED is reported exactly once, after worker shutdown.
        if unsafe { SetServiceStatus(self.0, &status) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

unsafe extern "system" fn service_main(_: u32, _: *mut *mut u16) {
    // SAFETY: the UTF-16 name and handler live for the duration of the process.
    let handle =
        unsafe { RegisterServiceCtrlHandlerExW(w!("ScadaServer"), Some(control), ptr::null()) };
    if handle.is_null() {
        return;
    }
    let status = Reporter(handle);
    let result = std::panic::catch_unwind(|| -> anyhow::Result<()> {
        status.report(SERVICE_START_PENDING, 70000, false)?;
        crate::host::run(
            CONFIG.get().expect("dispatcher configuration").clone(),
            |_| Ok(status.report(SERVICE_RUNNING, 0, false)?),
            async {
                STOP.notified().await;
                let _ = status.report(SERVICE_STOP_PENDING, 20000, false);
            },
        )
    });
    let _ = status.report(SERVICE_STOPPED, 0, !matches!(result, Ok(Ok(()))));
}
