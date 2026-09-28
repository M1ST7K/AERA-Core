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

fn allowed_external_url(url: &str) -> bool {
    let approved = url.starts_with("https://app.hubspot.com/oauth/authorize?")
        || url.starts_with("https://oauth.yandex.com/authorize?");
    url.len() <= 4096 && approved && !url.chars().any(|ch| ch.is_control())
}

#[cfg(test)]
mod external_url_tests {
    use super::allowed_external_url;

    #[test]
    fn oauth_browser_allowlist_accepts_known_providers_and_rejects_injection() {
        assert!(allowed_external_url(
            "https://app.hubspot.com/oauth/authorize?client_id=x&state=y"
        ));
        assert!(allowed_external_url(
            "https://oauth.yandex.com/authorize?response_type=code&client_id=x&state=y"
        ));
        assert!(!allowed_external_url(
            "https://evil.example/oauth/authorize?state=y"
        ));
        assert!(!allowed_external_url(
            "http://app.hubspot.com/oauth/authorize?state=y"
        ));
        assert!(!allowed_external_url(
            "https://oauth.yandex.com.evil.example/authorize?state=y"
        ));
        assert!(!allowed_external_url(
            "https://app.hubspot.com/oauth/authorize?state=y\nhttps://evil.example"
        ));
    }
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    if !allowed_external_url(&url) {
        return Err("external URL is not an approved OAuth destination".into());
    }
    #[cfg(windows)]
    {
        std::process::Command::new("rundll32.exe")
            .arg("url.dll,FileProtocolHandler")
            .arg(&url)
            .spawn()
            .map(|_| ())
            .map_err(|error| format!("open browser: {error}"))
    }
    #[cfg(not(windows))]
    {
        let _ = url;
        Err("external OAuth browser launch is supported by the Windows desktop build".into())
    }
}

pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            session_load,
            session_save,
            session_clear,
            open_external_url
        ])
        .run(tauri::generate_context!())
        .expect("error while running AERA");
}
