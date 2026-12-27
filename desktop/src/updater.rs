// Compiled only when both the release channel and its independent public key
// are supplied at build time. There is no renderer command for updating.
use std::{
    ffi::{c_char, CString},
    sync::Mutex,
    time::Duration,
};
use tauri::{AppHandle, Builder, Manager, Wry};
use tauri_plugin_updater::{Update, UpdaterExt};

static READY: Mutex<Option<(Update, Vec<u8>)>> = Mutex::new(None);
extern "C" {
    fn or3_updates_enabled() -> bool;
    fn or3_update_ready(version: *const c_char);
}

pub fn configure(builder: Builder<Wry>) -> Builder<Wry> {
    builder.plugin(
        tauri_plugin_updater::Builder::new()
            .pubkey(env!("OR3_UPDATE_PUBLIC_KEY"))
            .build(),
    )
}

/// At launch and then once a day, because the app stays open for weeks.
pub fn check(app: AppHandle) {
    std::thread::spawn(move || loop {
        if unsafe { or3_updates_enabled() } && READY.lock().unwrap().is_none() {
            let _ = tauri::async_runtime::block_on(look(&app));
        }
        std::thread::sleep(Duration::from_secs(24 * 60 * 60));
    });
}

async fn look(app: &AppHandle) -> Option<()> {
    let url = tauri::Url::parse(env!("OR3_UPDATE_URL")).ok()?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let builder = app.updater_builder().endpoints(vec![url.clone()]).ok()?;
    let updater = builder.timeout(Duration::from_secs(120)).build().ok()?;
    let update = updater.check().await.ok()??;
    if update.download_url.origin() != url.origin() {
        return None;
    }
    let bytes = update.download(|_, _| {}, || {}).await.ok()?;
    let version = CString::new(update.version.as_str()).ok()?;
    *READY.lock().unwrap() = Some((update, bytes));
    unsafe { or3_update_ready(version.as_ptr()) }
    Some(())
}

// Called only after the user quits and the connector has completely stopped.
pub fn finish(app: AppHandle) {
    let ready = READY.lock().unwrap().take();
    std::thread::spawn(move || {
        if let Some((update, bytes)) = ready {
            if unsafe { or3_updates_enabled() } && backup(&app, &update.current_version).is_some() {
                let _ = update.install(bytes);
            }
        }
        app.exit(0);
    });
}

fn backup(app: &AppHandle, version: &str) -> Option<()> {
    let app_dir = app.path().app_local_data_dir().ok()?;
    let current = std::env::current_exe().ok()?;
    let bundle = current.ancestors().nth(3)?;
    let previous = app_dir.join(format!("OR3-{version}.app"));
    if bundle.extension()? != "app" {
        return None;
    }
    // Left by an update that didn't go through. It is already the copy we want.
    if previous.exists() {
        return Some(());
    }
    // Only a whole copy gets the final name.
    let copying = app_dir.join("OR3-copying.app");
    let _ = std::fs::remove_dir_all(&copying);
    std::fs::create_dir_all(&app_dir).ok()?;
    let result = std::process::Command::new("/usr/bin/ditto")
        .arg(bundle)
        .arg(&copying)
        .status()
        .ok()?;
    if !result.success() {
        return None;
    }
    std::fs::rename(copying, &previous).ok()?;
    // One is enough to go back to.
    for entry in std::fs::read_dir(&app_dir).ok()?.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with("OR3-") && name.ends_with(".app") && entry.path() != previous {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
    Some(())
}
