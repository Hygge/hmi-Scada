// After pool closure the SQLite worker can briefly hold the last file handle on Windows.
pub fn remove_test_dir(dir: &std::path::Path) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        match std::fs::remove_dir_all(dir) {
            Ok(()) => return,
            Err(e)
                if cfg!(windows)
                    && e.raw_os_error() == Some(32)
                    && std::time::Instant::now() < deadline =>
            {
                std::thread::sleep(std::time::Duration::from_millis(30));
            }
            Err(e) => panic!("test cleanup failed for {}: {e}", dir.display()),
        }
    }
}
