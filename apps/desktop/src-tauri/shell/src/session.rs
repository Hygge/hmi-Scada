//! Per-user handoff for a running local engine. Never put tokens in launch arguments or URLs.
use anyhow::Result;
use std::{
    fs,
    io::{Read, Write},
    path::Path,
};

#[cfg(windows)]
fn protect(data: &mut [u8], encrypt: bool) -> Result<Vec<u8>> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
        },
    };

    let input = CRYPT_INTEGER_BLOB {
        cbData: data.len().try_into()?,
        pbData: data.as_mut_ptr(),
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    // SAFETY: input and output live across the synchronous call. DPAPI returns a LocalAlloc
    // buffer on success. Copy its exact length, then release it once.
    unsafe {
        let ok = if encrypt {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        anyhow::ensure!(!output.pbData.is_null(), "本机服务凭据为空");
        let bytes = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData.cast());
        Ok(bytes)
    }
}

pub fn write(file: &Path, data: Vec<u8>) -> Result<()> {
    #[cfg(windows)]
    let data = protect(&mut { data }, true)?;
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(file)?.write_all(&data)?;
    Ok(())
}

pub fn read(file: &Path) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    fs::File::open(file)?.take(16384).read_to_end(&mut bytes)?;
    #[cfg(windows)]
    let bytes = protect(&mut bytes, false)?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    #[test]
    fn session_roundtrip() {
        let file = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let data = b"private session";
        super::write(&file, data.to_vec()).unwrap();
        #[cfg(windows)]
        assert_ne!(std::fs::read(&file).unwrap(), data);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&file).unwrap().permissions().mode() & 0o077,
                0
            );
        }
        assert_eq!(super::read(&file).unwrap(), data);
        std::fs::remove_file(file).unwrap();
    }
}
