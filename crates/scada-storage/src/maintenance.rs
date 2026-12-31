use crate::Storage;
use chrono::Utc;
use scada_core::history::Retention;
use serde::Serialize;
use std::{
    io,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    sync::watch,
    time::{Instant, sleep, timeout},
};
use tracing::warn;
use uuid::Uuid;

pub(crate) const PAGE: u64 = 2000;

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MaintenanceStatus {
    pub disk_total_bytes: Option<u64>,
    pub disk_available_bytes: Option<u64>,
    pub disk_warning_percent: u8,
    pub disk_warning: bool,
    pub disk_error: Option<String>,
    pub last_cleanup_ms: Option<i64>,
    pub cleaned_points: u64,
    pub cleanup_error: Option<String>,
}

#[cfg(windows)]
fn capacity(path: &Path) -> io::Result<(u64, u64)> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let name: Vec<u16> = path
        .canonicalize()?
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect();
    let (mut available, mut total) = (0, 0);
    // SAFETY: name is NUL terminated and both output pointers live through the call.
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            name.as_ptr(),
            &mut available,
            &mut total,
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((total, available))
}

#[cfg(unix)]
fn capacity(path: &Path) -> io::Result<(u64, u64)> {
    use std::os::unix::ffi::OsStrExt;
    let name = std::ffi::CString::new(path.as_os_str().as_bytes())?;
    let mut stat = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: statvfs initializes the output on success. The path lives through the call.
    let stat = unsafe {
        if libc::statvfs(name.as_ptr(), stat.as_mut_ptr()) != 0 {
            return Err(io::Error::last_os_error());
        }
        stat.assume_init()
    };
    let block = stat.f_frsize as u64;
    Ok((
        (stat.f_blocks as u64).saturating_mul(block),
        (stat.f_bavail as u64).saturating_mul(block),
    ))
}

#[cfg(not(any(windows, unix)))]
fn capacity(_: &Path) -> io::Result<(u64, u64)> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "disk metrics unsupported",
    ))
}

fn low_space(total: u64, available: u64, threshold: u8) -> bool {
    total > 0
        && u128::from(total.saturating_sub(available)) * 100
            >= u128::from(total) * u128::from(threshold)
}

pub struct Maintenance {
    policy: watch::Sender<Retention>,
    state: watch::Receiver<MaintenanceStatus>,
}

impl Maintenance {
    pub(crate) fn start(
        storage: Arc<dyn Storage>,
        dir: Option<PathBuf>,
        project: Uuid,
        initial: Retention,
    ) -> Self {
        let status = MaintenanceStatus {
            disk_warning_percent: initial.disk_warning_percent,
            ..Default::default()
        };
        let (policy, mut rx) = watch::channel(initial);
        let (tx, state) = watch::channel(status.clone());
        tokio::spawn(async move {
            let mut status = status;
            let mut next_cleanup = Instant::now();
            'monitor: loop {
                if rx.has_changed().is_err() {
                    break;
                }
                let check_again = Instant::now() + Duration::from_secs(60);
                let rules = rx.borrow_and_update().clone();
                status.disk_warning_percent = rules.disk_warning_percent;
                if let Some(path) = dir.clone() {
                    let was_low = status.disk_warning;
                    let disk = tokio::task::spawn_blocking(move || capacity(&path))
                        .await
                        .map_err(io::Error::other)
                        .and_then(|v| v);
                    match disk {
                        Ok((total, available)) => {
                            status.disk_total_bytes = Some(total);
                            status.disk_available_bytes = Some(available);
                            status.disk_error = None;
                            status.disk_warning =
                                low_space(total, available, rules.disk_warning_percent);
                            if !was_low && status.disk_warning {
                                warn!(%project,available,total,"archive volume low on space");
                                next_cleanup = Instant::now();
                            }
                        }
                        Err(e) => {
                            warn!(%project,%e,"archive volume check failed");
                            status.disk_error = Some(e.to_string());
                            status.disk_total_bytes = None;
                            status.disk_available_bytes = None;
                            status.disk_warning = false;
                        }
                    }
                }
                tx.send_replace(status.clone());
                if Instant::now() >= next_cleanup {
                    let now = Utc::now();
                    loop {
                        // Re-evaluate a changed policy before the next destructive page.
                        if rx.has_changed().unwrap_or(true) {
                            break;
                        }
                        let result = timeout(
                            Duration::from_secs(30),
                            storage.prune_history(project, &rules, now),
                        )
                        .await;
                        let count = match result {
                            Ok(Ok(count)) => count,
                            failure => {
                                let msg = match failure {
                                    Ok(Err(e)) => e.to_string(),
                                    _ => "history cleanup timeout".into(),
                                };
                                warn!(%project,%msg,"history cleanup failed");
                                status.cleanup_error = Some(msg);
                                next_cleanup = Instant::now() + Duration::from_secs(60);
                                break;
                            }
                        };
                        status.cleanup_error = None;
                        status.cleaned_points += count;
                        status.last_cleanup_ms = Some(Utc::now().timestamp_millis());
                        tx.send_replace(status.clone());
                        if count < PAGE {
                            next_cleanup = Instant::now()
                                + Duration::from_secs(if status.disk_warning { 300 } else { 3600 });
                            break;
                        }
                        sleep(Duration::from_millis(50)).await;
                        // Long catch-up jobs still refresh disk metrics.
                        if Instant::now() >= check_again {
                            continue 'monitor;
                        }
                    }
                    tx.send_replace(status.clone());
                }
                tokio::select! {
                    result=rx.changed()=>{
                        if result.is_err(){break}
                        next_cleanup=Instant::now();
                    }
                    _=tokio::time::sleep_until(check_again.min(next_cleanup))=>{}
                }
            }
        });
        Self { policy, state }
    }

    pub fn update(&self, next: Retention) {
        self.policy.send_if_modified(|current| {
            if *current == next {
                return false;
            }
            *current = next;
            true
        });
    }

    pub fn status(&self) -> MaintenanceStatus {
        self.state.borrow().clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn warning_threshold_is_inclusive() {
        assert!(!low_space(100, 16, 85));
        assert!(low_space(100, 15, 85));
        assert!(low_space(u64::MAX, 0, 100));
        assert!(!low_space(0, 0, 80));
        let (total, available) = capacity(&std::env::temp_dir()).unwrap();
        assert!(total > 0 && available <= total);
    }
}
