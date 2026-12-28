use std::{
    ffi::{c_char, c_void, CString},
    sync::OnceLock,
};
use tauri::{
    webview::{DownloadEvent, NewWindowResponse},
    Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};

extern "C" {
    fn or3_claim() -> bool;
    fn or3_start(view: *mut c_void, script: *const c_char, workspace: *const c_char);
    fn or3_open();
    fn or3_reset();
    fn or3_quit() -> bool;
    fn or3_link(url: *const c_char);
    fn or3_save(url: *const c_char, name: *const c_char) -> *const c_char;
    fn or3_saved(url: *const c_char, whole: bool);
}
static APP: OnceLock<tauri::AppHandle> = OnceLock::new();
#[no_mangle]
extern "C" fn or3_exit() {
    if let Some(app) = APP.get() {
        #[cfg(feature = "tauri-plugin-updater")]
        updater::finish(app.clone());
        #[cfg(not(feature = "tauri-plugin-updater"))]
        app.exit(0);
    }
}

fn external(url: &tauri::Url) {
    if url.scheme() == "https" && url.username().is_empty() && url.password().is_none() {
        if let Ok(link) = CString::new(url.as_str()) {
            unsafe { or3_link(link.as_ptr()) }
        }
    }
}

fn main() {
    if !unsafe { or3_claim() } {
        return;
    }
    let builder = tauri::Builder::default().invoke_system("");
    // A check beside every screen also leaves the keyboard where it was.
    #[cfg(feature = "shell-check")]
    let builder = builder
        .activate_ignoring_other_apps(std::env::var_os("OR3_CHECK_OFF_SCREEN").is_none_or(|v| v != "1"));
    #[cfg(feature = "tauri-plugin-updater")]
    let builder = updater::configure(builder);
    let app = builder
        .setup(|app| {
            let _ = APP.set(app.handle().clone());
            let window =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("boot.html".into()))
                    .title("OR3")
                    .inner_size(1180., 820.)
                    .min_inner_size(760., 530.)
                    .visible(false)
                    // Shows the window's own colour, with the page below it.
                    .title_bar_style(tauri::TitleBarStyle::Transparent)
                    .disable_drag_drop_handler()
                    .on_page_load(|_, page| {
                        if matches!(page.event(), tauri::webview::PageLoadEvent::Started) {
                            unsafe { or3_reset() };
                        }
                    })
                    .on_navigation(|url| {
                        if url.scheme() == "tauri"
                            && url.host_str() == Some("localhost")
                            && url.port().is_none()
                            && url.username().is_empty()
                            && url.password().is_none()
                        {
                            return matches!(
                                url.path(),
                                "/" | "/boot.html"
                                    | "/chat"
                                    | "/agents/this-mac"
                                    | "/openrouter-callback"
                            );
                        }
                        external(url);
                        false
                    })
                    .on_new_window(|url, _| {
                        external(&url);
                        NewWindowResponse::Deny
                    })
                    .on_download(|_, event| {
                        match event {
                            DownloadEvent::Requested { url, destination } => {
                                if !matches!(url.scheme(), "blob" | "data" | "tauri" | "https") {
                                    return false;
                                }
                                let name = destination
                                    .file_name()
                                    .and_then(|s| s.to_str())
                                    .unwrap_or("Download");
                                let (Ok(url), Ok(name)) =
                                    (CString::new(url.as_str()), CString::new(name))
                                else {
                                    return false;
                                };
                                let path = unsafe { or3_save(url.as_ptr(), name.as_ptr()) };
                                if path.is_null() {
                                    return false;
                                }
                                *destination = unsafe { std::ffi::CStr::from_ptr(path) }
                                    .to_string_lossy()
                                    .as_ref()
                                    .into();
                            }
                            DownloadEvent::Finished { url, success, .. } => {
                                if let Ok(url) = CString::new(url.as_str()) {
                                    unsafe { or3_saved(url.as_ptr(), success) }
                                }
                            }
                            _ => {}
                        }
                        true
                    });
            #[cfg(feature = "shell-check")]
            let window = window.incognito(true);
            let window = window.build()?;
            window.with_webview(|webview| {
                let script = CString::new(include_str!("bridge.js")).unwrap();
                let workspace = CString::new(include_str!("workspace.js")).unwrap();
                unsafe { or3_start(webview.inner().cast(), script.as_ptr(), workspace.as_ptr()) }
            })?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Could not start OR3");
    #[cfg(feature = "tauri-plugin-updater")]
    updater::check(app.handle().clone());
    app.run(|app, event| match event {
        RunEvent::WindowEvent {
            event: WindowEvent::CloseRequested { api, .. },
            ..
        } => {
            api.prevent_close();
            if let Some(window) = app.get_webview_window("main") {
                // Closing the window leaves its panel mounted in the menu bar.
                let _ = window.eval("window.dispatchEvent(new Event('or3-panel-dismissed'))");
                let _ = window.hide();
            }
        }
        RunEvent::Reopen { .. } => unsafe { or3_open() },
        RunEvent::ExitRequested { api, .. } if !unsafe { or3_quit() } => api.prevent_exit(),
        _ => {}
    });
}
#[cfg(feature = "tauri-plugin-updater")]
mod updater;
