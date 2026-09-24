/// The shell is intentionally thin: no custom commands, no plugins, no secrets.
/// All business logic and provider credentials live on the AERA backend.
pub fn run() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running AERA");
}
