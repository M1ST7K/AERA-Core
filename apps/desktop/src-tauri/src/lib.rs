//! Thin native shell. Refresh tokens live in the OS credential store on Windows, and Desktop
//! browser authentication uses an RFC 8252-style loopback callback. Provider secrets never
//! enter this process.

use serde::Serialize;
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    net::{TcpListener, TcpStream},
    process::Command,
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::State;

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

struct CallbackHandle {
    result: mpsc::Receiver<Result<String, String>>,
    cancel: mpsc::Sender<()>,
}

#[derive(Default)]
struct DesktopAuthCallbacks(Mutex<HashMap<String, CallbackHandle>>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CallbackRegistration {
    id: String,
    redirect_uri: String,
}

static CALLBACK_COUNTER: AtomicU64 = AtomicU64::new(1);

fn valid_state(value: &str) -> bool {
    (32..=128).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'-'))
}

fn query_value<'a>(target: &'a str, key: &str) -> Option<&'a str> {
    let (_, query) = target.split_once('?')?;
    query.split('&').find_map(|pair| {
        let (candidate, value) = pair.split_once('=')?;
        (candidate == key).then_some(value)
    })
}

fn callback_response(stream: &mut TcpStream, ok: bool) -> std::io::Result<()> {
    let (status, title, body) = if ok {
        (
            "200 OK",
            "Вход выполнен",
            "Авторизация завершена. Можно закрыть эту вкладку и вернуться в AERA.",
        )
    } else {
        (
            "400 Bad Request",
            "Не удалось завершить вход",
            "Вернитесь в приложение AERA и запустите вход ещё раз.",
        )
    };
    let html = format!(
        "<!doctype html><html lang=\"ru\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>{title}</title><style>body{{font-family:system-ui;background:#080b10;color:#f5f7fb;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px}}main{{max-width:520px;text-align:center}}p{{color:#9ca7b8;line-height:1.6}}</style><main><h1>{title}</h1><p>{body}</p></main></html>"
    );
    let headers = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nPragma: no-cache\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nContent-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'\r\nConnection: close\r\n\r\n",
        html.len()
    );
    stream.write_all(headers.as_bytes())?;
    stream.write_all(html.as_bytes())?;
    stream.flush()
}

fn run_callback_listener(
    listener: TcpListener,
    expected_state: String,
    sender: mpsc::Sender<Result<String, String>>,
    cancel: mpsc::Receiver<()>,
) {
    if listener.set_nonblocking(true).is_err() {
        let _ = sender.send(Err("callback listener configuration failed".into()));
        return;
    }
    let deadline = Instant::now() + Duration::from_secs(120);
    loop {
        match cancel.try_recv() {
            Ok(()) | Err(mpsc::TryRecvError::Disconnected) => return,
            Err(mpsc::TryRecvError::Empty) => {}
        }
        if Instant::now() >= deadline {
            let _ = sender.send(Err("desktop authorization timed out".into()));
            return;
        }
        match listener.accept() {
            Ok((mut stream, address)) => {
                if !address.ip().is_loopback() {
                    let _ = callback_response(&mut stream, false);
                    continue;
                }
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                let mut request_line = String::new();
                let read = BufReader::new(&stream).read_line(&mut request_line);
                if read.is_err() || request_line.len() > 8_192 {
                    let _ = callback_response(&mut stream, false);
                    continue;
                }
                let mut parts = request_line.split_whitespace();
                let method = parts.next();
                let target = parts.next();
                if method != Some("GET") {
                    let _ = callback_response(&mut stream, false);
                    continue;
                }
                let Some(target) = target else {
                    let _ = callback_response(&mut stream, false);
                    continue;
                };
                if !target.starts_with("/callback?")
                    || query_value(target, "state") != Some(expected_state.as_str())
                {
                    // A random local request must not be able to cancel the real authorization.
                    let _ = callback_response(&mut stream, false);
                    continue;
                }
                let code = query_value(target, "code").filter(|value| {
                    value.starts_with("dac_")
                        && value.len() <= 128
                        && value
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                });
                if let Some(code) = code {
                    let _ = callback_response(&mut stream, true);
                    let _ = sender.send(Ok(code.to_string()));
                } else {
                    let _ = callback_response(&mut stream, false);
                    let _ = sender.send(Err("authorization callback did not contain a valid code".into()));
                }
                return;
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(25));
            }
            Err(_) => {
                let _ = sender.send(Err("desktop authorization callback failed".into()));
                return;
            }
        }
    }
}

#[tauri::command]
fn auth_callback_prepare(
    expected_state: String,
    callbacks: State<'_, DesktopAuthCallbacks>,
) -> Result<CallbackRegistration, String> {
    if !valid_state(&expected_state) {
        return Err("invalid authorization state".into());
    }
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|_| "cannot bind loopback callback")?;
    let port = listener
        .local_addr()
        .map_err(|_| "cannot read loopback callback address")?
        .port();
    if port < 1024 {
        return Err("invalid loopback callback port".into());
    }
    let id = format!(
        "callback_{}_{}_{}",
        std::process::id(),
        port,
        CALLBACK_COUNTER.fetch_add(1, Ordering::Relaxed)
    );
    let redirect_uri = format!("http://127.0.0.1:{port}/callback");
    let (sender, receiver) = mpsc::channel();
    let (cancel_sender, cancel_receiver) = mpsc::channel();
    callbacks
        .0
        .lock()
        .map_err(|_| "callback state unavailable")?
        .insert(
            id.clone(),
            CallbackHandle {
                result: receiver,
                cancel: cancel_sender,
            },
        );
    thread::spawn(move || run_callback_listener(listener, expected_state, sender, cancel_receiver));
    Ok(CallbackRegistration { id, redirect_uri })
}

#[tauri::command]
fn auth_callback_wait(
    id: String,
    callbacks: State<'_, DesktopAuthCallbacks>,
) -> Result<String, String> {
    let handle = callbacks
        .0
        .lock()
        .map_err(|_| "callback state unavailable")?
        .remove(&id)
        .ok_or_else(|| "authorization callback not found".to_string())?;
    handle
        .result
        .recv_timeout(Duration::from_secs(125))
        .map_err(|_| "desktop authorization timed out".to_string())?
}

#[tauri::command]
fn auth_callback_cancel(
    id: String,
    callbacks: State<'_, DesktopAuthCallbacks>,
) -> Result<(), String> {
    if let Some(handle) = callbacks
        .0
        .lock()
        .map_err(|_| "callback state unavailable")?
        .remove(&id)
    {
        let _ = handle.cancel.send(());
    }
    Ok(())
}

fn allowed_external_url(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 4_096
        && !value.chars().any(char::is_control)
        && (value.starts_with("https://") || value.starts_with("http://127.0.0.1:"))
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    if !allowed_external_url(&url) {
        return Err("external URL rejected".into());
    }

    #[cfg(windows)]
    let child = Command::new("rundll32.exe")
        .arg("url.dll,FileProtocolHandler")
        .arg(&url)
        .spawn();

    #[cfg(target_os = "macos")]
    let child = Command::new("open").arg(&url).spawn();

    #[cfg(all(unix, not(target_os = "macos")))]
    let child = Command::new("xdg-open").arg(&url).spawn();

    child.map(|_| ()).map_err(|_| "could not open system browser".into())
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
        .manage(DesktopAuthCallbacks::default())
        .invoke_handler(tauri::generate_handler![
            auth_callback_prepare,
            auth_callback_wait,
            auth_callback_cancel,
            open_external_url,
            session_load,
            session_save,
            session_clear
        ])
        .run(tauri::generate_context!())
        .expect("error while running AERA");
}

#[cfg(test)]
mod desktop_auth_tests {
    use super::{allowed_external_url, query_value, valid_state};

    #[test]
    fn validates_pkce_state_shape() {
        assert!(valid_state(&"s".repeat(32)));
        assert!(valid_state("abcdefghijklmnopqrstuvwxyzABCDEF0123456789-._~"));
        assert!(!valid_state("short"));
        assert!(!valid_state(&format!("{}!", "s".repeat(32))));
    }

    #[test]
    fn only_opens_https_or_loopback_http_urls() {
        assert!(allowed_external_url("https://app.aera.example/v1/auth/desktop/authorize"));
        assert!(allowed_external_url("http://127.0.0.1:8787/v1/auth/desktop/authorize"));
        assert!(!allowed_external_url("http://attacker.example/"));
        assert!(!allowed_external_url("file:///etc/passwd"));
    }

    #[test]
    fn extracts_unreserved_callback_values() {
        let target = "/callback?code=dac_abc-123&state=state_123";
        assert_eq!(query_value(target, "code"), Some("dac_abc-123"));
        assert_eq!(query_value(target, "state"), Some("state_123"));
    }
}
