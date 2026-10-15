//! Thin Windows shell. Custom commands persist the AERA refresh token in Windows Credential
//! Manager and open only the explicitly allowlisted Google OAuth consent URL. Provider secrets
//! never enter this process.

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

    fn load_for(target_name: &str) -> Result<Option<String>, String> {
        unsafe {
            let target = wide(target_name);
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

    fn save_for(target_name: &str, token: &str) -> Result<(), String> {
        let mut target = wide(target_name);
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

    fn clear_for(target_name: &str) -> Result<(), String> {
        let target = wide(target_name);
        unsafe {
            if CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) == 0
                && GetLastError() != ERROR_NOT_FOUND
            {
                return Err(format!("CredDeleteW {}", GetLastError()));
            }
        }
        Ok(())
    }

    pub fn load() -> Result<Option<String>, String> {
        load_for(TARGET)
    }

    pub fn save(token: &str) -> Result<(), String> {
        save_for(TARGET, token)
    }

    pub fn clear() -> Result<(), String> {
        clear_for(TARGET)
    }

    #[cfg(test)]
    mod tests {
        use super::{clear_for, load_for, save_for};

        struct Cleanup(String);

        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = clear_for(&self.0);
            }
        }

        #[test]
        fn windows_credential_manager_roundtrip_uses_isolated_target() {
            let target = format!("app.aera.desktop/test-refresh-token-{}", std::process::id());
            let _cleanup = Cleanup(target.clone());

            clear_for(&target).expect("test credential should start cleared");
            assert_eq!(load_for(&target).expect("empty load should succeed"), None);

            save_for(&target, "aera-native-smoke-token").expect("test credential should save");
            assert_eq!(
                load_for(&target).expect("saved credential should load"),
                Some("aera-native-smoke-token".to_string())
            );

            clear_for(&target).expect("test credential should clear");
            assert_eq!(
                load_for(&target).expect("cleared load should succeed"),
                None
            );
        }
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

fn oauth_url_allowed(url: &str) -> bool {
    const BASE: &str = "https://accounts.google.com/o/oauth2/v2/auth";
    url == BASE
        || url
            .strip_prefix(BASE)
            .is_some_and(|rest| rest.starts_with('?'))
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

#[tauri::command]
fn open_oauth_url(url: String) -> Result<(), String> {
    if !oauth_url_allowed(&url) {
        return Err("OAuth URL is not allowlisted".into());
    }

    #[cfg(windows)]
    let result = std::process::Command::new("rundll32.exe")
        .arg("url.dll,FileProtocolHandler")
        .arg(&url)
        .spawn();

    #[cfg(target_os = "macos")]
    let result = std::process::Command::new("open").arg(&url).spawn();

    #[cfg(all(unix, not(target_os = "macos")))]
    let result = std::process::Command::new("xdg-open").arg(&url).spawn();

    result
        .map(|_| ())
        .map_err(|error| format!("failed to open OAuth browser: {error}"))
}

#[cfg(test)]
mod oauth_url_tests {
    use super::oauth_url_allowed;

    #[test]
    fn only_google_oauth_consent_url_is_allowed() {
        assert!(oauth_url_allowed(
            "https://accounts.google.com/o/oauth2/v2/auth?client_id=a&state=b"
        ));
        assert!(!oauth_url_allowed(
            "https://accounts.google.com.evil.test/o/oauth2/v2/auth"
        ));
        assert!(!oauth_url_allowed(
            "https://accounts.google.com/ServiceLogin"
        ));
        assert!(!oauth_url_allowed(
            "http://accounts.google.com/o/oauth2/v2/auth"
        ));
        assert!(!oauth_url_allowed("file:///etc/passwd"));
        assert!(!oauth_url_allowed("javascript:alert(1)"));
    }
}

pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            session_load,
            session_save,
            session_clear,
            open_oauth_url
        ])
        .run(tauri::generate_context!())
        .expect("error while running AERA");
}
