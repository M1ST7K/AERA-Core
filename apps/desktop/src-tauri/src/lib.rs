//! Thin Windows shell. The only custom commands persist the AERA refresh token in
//! Windows Credential Manager. Provider secrets never enter this process.

#[cfg(windows)]
mod store {
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_NOT_FOUND};
    use windows_sys::Win32::Security::Credentials::{
        CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE,
        CRED_TYPE_GENERIC,
    };

    const TARGET: &str = "app.aera.desktop/refresh-token";

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub fn load() -> Result<Option<String>, String> {
        unsafe {
            let target = wide(TARGET);
            let mut cred = std::ptr::null_mut::<CREDENTIALW>();
            if CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut cred) == 0 {
                let err = GetLastError();
                return if err == ERROR_NOT_FOUND {
                    Ok(None)
                } else {
                    Err(format!("CredReadW {err}"))
                };
            }
            let blob = std::slice::from_raw_parts(
                (*cred).CredentialBlob,
                (*cred).CredentialBlobSize as usize,
            );
            let token = String::from_utf8(blob.to_vec()).map_err(|_| "invalid utf-8".to_string());
            CredFree(cred.cast());
            token.map(|value| if value.is_empty() { None } else { Some(value) })
        }
    }

    pub fn save(token: &str) -> Result<(), String> {
        let mut target = wide(TARGET);
        let mut user = wide("aera");
        let mut blob = token.as_bytes().to_vec();
        unsafe {
            let mut cred = std::mem::zeroed::<CREDENTIALW>();
            cred.Type = CRED_TYPE_GENERIC;
            cred.TargetName = target.as_mut_ptr();
            cred.CredentialBlobSize = blob.len() as u32;
            cred.CredentialBlob = blob.as_mut_ptr();
            cred.Persist = CRED_PERSIST_LOCAL_MACHINE;
            cred.UserName = user.as_mut_ptr();
            if CredWriteW(&cred, 0) == 0 {
                return Err(format!("CredWriteW {}", GetLastError()));
            }
        }
        Ok(())
    }

    pub fn clear() -> Result<(), String> {
        let target = wide(TARGET);
        unsafe {
            if CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) == 0
                && GetLastError() != ERROR_NOT_FOUND
            {
                return Err(format!("CredDeleteW {}", GetLastError()));
            }
        }
        Ok(())
    }
}

/// Non-Windows Tauri builds keep the refresh token in memory only.
#[cfg(not(windows))]
mod store {
    pub fn load() -> Result<Option<String>, String> {
        Ok(None)
    }
    pub fn save(_token: &str) -> Result<(), String> {
        Ok(())
    }
    pub fn clear() -> Result<(), String> {
        Ok(())
    }
}

#[tauri::command]
fn session_load() -> Result<Option<String>, String> {
    store::load()
}

#[tauri::command]
fn session_save(token: String) -> Result<(), String> {
    if token.is_empty() {
        return Err("empty token".into());
    }
    store::save(&token)
}

#[tauri::command]
fn session_clear() -> Result<(), String> {
    store::clear()
}

pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            session_load,
            session_save,
            session_clear
        ])
        .run(tauri::generate_context!())
        .expect("error while running AERA");
}
