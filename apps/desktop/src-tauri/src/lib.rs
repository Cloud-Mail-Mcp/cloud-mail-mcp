//! Cloud Mail MCP for Mac, Windows and iPhone: a window onto your own Cloud Mail MCP server.
//!
//! The window runs the same panel as the server's /admin (built with `--mode desktop`), talking to
//! the server's /api/v1 with this app's sign-in. It never talks to IMAP or SMTP itself; mail-host
//! passwords stay on the server. This side adds what a browser tab can't: a sign-in kept in the
//! Keychain (Windows: Credential Manager), new-mail notifications and the unread count while the
//! window is closed, mailto: links, downloads and automatic updates. (`desktop` and `mobile` are
//! set by tauri-build. A phone has no tray, no second window and no updater, and iOS pauses the app
//! in the background: there the unread count is kept while it's open.)

pub mod auth;
#[cfg(desktop)]
#[cfg_attr(not(windows), allow(dead_code))]
mod badge;
#[cfg(debug_assertions)]
mod dev;
mod download;
mod notifier;
#[cfg(target_os = "ios")]
mod share;
#[cfg(desktop)]
mod updates;

use auth::{Auth, Session, SignInEvent};
use std::sync::{Arc, Mutex};
#[cfg(desktop)]
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::NewWindowResponse,
    WindowEvent, Wry,
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

#[cfg(desktop)]
pub(crate) const TRAY_ID: &str = "main";
/// Starting the app with this quits the one that is running (for scripts; used by the tests).
#[cfg(desktop)]
const QUIT_ARG: &str = "--quit";

struct AppState {
    auth: Arc<Auth>,
    /// The sign-in in progress: gets the browser's com.cloudmailmcp.desktop: link, or Cancel.
    sign_in_events: Mutex<Option<tokio::sync::mpsc::UnboundedSender<SignInEvent>>>,
    notifier: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    /// mailto: links (and other "open this" requests) waiting for the window to pick them up.
    pending: Mutex<Vec<serde_json::Value>>,
    /// Windows: a downloaded update, installed when the app quits.
    #[cfg(windows)]
    pub(crate) update: Mutex<Option<updates::Ready>>,
}

// ─────────── window, unread count, "open this" requests ───────────

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        #[cfg(desktop)]
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// Unread inbox mail: next to the menu-bar icon and on the Dock icon; on Windows on the taskbar
/// button, and a dot on the icon next to the clock; on an iPhone on the app's icon.
pub(crate) fn set_unread(app: &AppHandle, n: i64) {
    let window = app.get_webview_window("main");
    #[cfg(desktop)]
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(if n > 0 {
            format!("Cloud Mail MCP: {n} unread")
        } else {
            "Cloud Mail MCP".to_string()
        }));
        #[cfg(not(windows))]
        let _ = tray.set_title(if n > 0 { Some(n.to_string()) } else { None });
        #[cfg(windows)]
        {
            let icon = tauri::include_image!("icons/32x32.png");
            let _ = tray.set_icon(Some(if n > 0 {
                let px = badge::dot(icon.rgba(), icon.width(), icon.height());
                tauri::image::Image::new_owned(px, icon.width(), icon.height())
            } else {
                icon
            }));
        }
    }
    #[cfg(not(windows))]
    if let Some(w) = window {
        let _ = w.set_badge_count(if n > 0 { Some(n) } else { None });
    }
    #[cfg(windows)]
    if let Some(w) = window {
        let _ = w.set_overlay_icon((n > 0).then(|| {
            let (px, width, height) = badge::count(n);
            tauri::image::Image::new_owned(px, width, height)
        }));
    }
}

pub(crate) fn queue_open(app: &AppHandle, target: serde_json::Value) {
    app.state::<AppState>().pending.lock().unwrap().push(target);
    let _ = app.emit("open-pending", ());
    show_main(app);
}

fn handle_urls(app: &AppHandle, urls: Vec<url::Url>) {
    for u in urls {
        #[cfg(debug_assertions)]
        eprintln!("link: {}:", u.scheme());
        if u.scheme() == auth::SCHEME {
            // The browser handing a sign-in back.
            if let Some(tx) = app
                .state::<AppState>()
                .sign_in_events
                .lock()
                .unwrap()
                .as_ref()
            {
                let _ = tx.send(SignInEvent::Callback(u.to_string()));
            }
            show_main(app);
        } else if u.scheme() == "mailto" {
            queue_open(app, serde_json::json!({ "mailto": u.as_str() }));
        }
    }
}

/// A link clicked in the window (in an email, or one of the panel's own): web pages open in the
/// person's browser, mailto: starts a message here. Anything else is ignored.
fn open_link(app: &AppHandle, url: &url::Url) {
    #[cfg(debug_assertions)]
    eprintln!("clicked: {url}");
    match url.scheme() {
        "http" | "https" | "tel" => {
            let _ = app.opener().open_url(url.as_str(), None::<&str>);
        }
        "mailto" => queue_open(app, serde_json::json!({ "mailto": url.as_str() })),
        _ => {}
    }
}

/// On Windows a link opened with the app arrives as a command-line argument, either of this
/// process or of a second one that hands it over.
#[cfg(desktop)]
#[cfg_attr(target_os = "macos", allow(dead_code))]
fn urls_in(args: impl IntoIterator<Item = String>) -> Vec<url::Url> {
    args.into_iter()
        .skip(1) // the program itself
        .filter_map(|a| url::Url::parse(&a).ok())
        .collect()
}

fn start_notifier(app: &AppHandle) {
    let state = app.state::<AppState>();
    let mut slot = state.notifier.lock().unwrap();
    if let Some(old) = slot.take() {
        old.abort();
    }
    *slot = Some(tauri::async_runtime::spawn(notifier::run(
        app.clone(),
        state.auth.clone(),
    )));
}

fn stop_notifier(app: &AppHandle) {
    if let Some(old) = app.state::<AppState>().notifier.lock().unwrap().take() {
        old.abort();
    }
    set_unread(app, 0);
}

// ─────────── commands (called by the panel, see apps/admin/src/desktop/bridge.ts) ───────────

#[tauri::command]
async fn session(state: State<'_, AppState>) -> Result<Session, String> {
    Ok(state.auth.session().await)
}

#[tauri::command]
async fn sign_in(
    app: AppHandle,
    state: State<'_, AppState>,
    server: String,
) -> Result<Session, String> {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    *state.sign_in_events.lock().unwrap() = Some(tx);
    let opener = app.clone();
    let result = state
        .auth
        .sign_in(
            &server,
            move |url| {
                opener
                    .opener()
                    .open_url(url, None::<&str>)
                    .map_err(|e| format!("Couldn't open your browser: {e}"))
            },
            rx,
        )
        .await;
    *state.sign_in_events.lock().unwrap() = None;
    let s = result?;
    show_main(&app);
    start_notifier(&app);
    Ok(s)
}

#[tauri::command]
fn cancel_sign_in(state: State<'_, AppState>) {
    if let Some(tx) = state.sign_in_events.lock().unwrap().take() {
        let _ = tx.send(SignInEvent::Cancel);
    }
}

#[tauri::command]
async fn access_token(state: State<'_, AppState>) -> Result<Option<String>, String> {
    state.auth.access_token().await
}

#[tauri::command]
async fn refresh(state: State<'_, AppState>, failed: Option<String>) -> Result<bool, String> {
    state.auth.refresh(failed.as_deref()).await
}

#[tauri::command]
async fn sign_out(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    stop_notifier(&app);
    state.auth.sign_out().await;
    Ok(())
}

#[tauri::command]
fn pending_open(state: State<'_, AppState>) -> Vec<serde_json::Value> {
    std::mem::take(&mut *state.pending.lock().unwrap())
}

/// Save an attachment in Downloads (a unique name, never overwriting) and show it in Finder or
/// File Explorer. On an iPhone: offer it in the share sheet (Save to Files, open in another app).
#[tauri::command]
async fn save_download(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("No file data.".into());
    };
    let raw_name = request
        .headers()
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| {
            url::form_urlencoded::parse(format!("n={v}").as_bytes())
                .next()
                .map(|(_, n)| n.into_owned())
        })
        .unwrap_or_else(|| "attachment".into());
    #[cfg(desktop)]
    {
        let dir = dirs::download_dir().ok_or("Couldn't find your Downloads folder.")?;
        let path = download::save(&dir, &raw_name, data)?;
        let _ = app.opener().reveal_item_in_dir(&path);
        Ok(path.to_string_lossy().into_owned())
    }
    #[cfg(mobile)]
    {
        // Only the share sheet needs it: what was shared before is cleared first.
        let dir = std::env::temp_dir().join("shared");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let path = download::save(&dir, &raw_name, data)?;
        let shown = path.to_string_lossy().into_owned();
        #[cfg(target_os = "ios")]
        app.run_on_main_thread(move || share::file(&path))
            .map_err(|e| e.to_string())?;
        Ok(shown)
    }
}

// ─────────── app ───────────

/// The menu of the menu-bar (Windows: notification area) icon. `update`: a version that is
/// downloaded and waiting (Windows).
#[cfg(desktop)]
pub(crate) fn tray_menu(app: &AppHandle, update: Option<&str>) -> tauri::Result<Menu<Wry>> {
    let menu = Menu::with_items(
        app,
        &[
            &MenuItem::with_id(app, "open", "Open Cloud Mail MCP", true, None::<&str>)?,
            &MenuItem::with_id(app, "compose", "New message", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
        ],
    )?;
    if let Some(version) = update {
        menu.append(&MenuItem::with_id(
            app,
            "update",
            format!("Restart to update to {version}"),
            true,
            None::<&str>,
        )?)?;
    }
    menu.append(&MenuItem::with_id(
        app,
        "quit",
        "Quit Cloud Mail MCP",
        true,
        cfg!(target_os = "macos").then_some("Cmd+Q"),
    )?)?;
    Ok(menu)
}

/// Windows: the first time the window is closed, say that the app is still there. (On a Mac
/// closing a window never quits the app, so nobody expects it to.)
#[cfg(windows)]
fn explain_tray_once(app: &AppHandle) {
    use tauri_plugin_notification::NotificationExt;
    let Ok(dir) = app.path().app_config_dir() else {
        return;
    };
    let _ = std::fs::create_dir_all(&dir);
    if std::fs::File::create_new(dir.join("tray-explained")).is_ok() {
        let _ = app
            .notification()
            .builder()
            .title("Cloud Mail MCP is still running")
            .body("So you hear about new mail. To quit, right-click its icon next to the clock.")
            .show();
    }
}

/// The window ("create": false in tauri.conf.json, to add the link handling here).
fn create_window(app: &tauri::App) -> tauri::Result<()> {
    let handle = app.handle().clone();
    let window = WebviewWindowBuilder::from_config(app, &app.config().app.windows[0])?;
    #[cfg(desktop)]
    let window = window.on_new_window(move |url, _| {
        open_link(&handle, &url);
        NewWindowResponse::Deny
    });
    // iOS has no new-window request; a link in an email arrives as an ordinary navigation.
    #[cfg(mobile)]
    let window = window.on_navigation(move |url| {
        let own = matches!(url.scheme(), "tauri" | "about" | "blob" | "data")
            || (cfg!(debug_assertions) && url.port() == Some(5174));
        if !own {
            open_link(&handle, url);
        }
        own
    });
    // Tauri's own file-drop handling keeps a page from using drag and drop on Windows
    // (dragging messages to a folder).
    #[cfg(windows)]
    let window = window.disable_drag_drop_handler();
    let _window = window.build()?;
    // iOS: by default the web view shrinks its page by the notch and home-bar areas, and the
    // panel pads for them too (env(safe-area-inset-*)), which left an empty band under the tabs.
    // Let the page use the whole screen and do the padding itself.
    #[cfg(target_os = "ios")]
    _window.with_webview(|webview| {
        use objc2::{msg_send, runtime::AnyObject};
        // UIScrollViewContentInsetAdjustmentBehavior.never
        const NEVER: isize = 2;
        unsafe {
            let web = &*(webview.inner() as *mut AnyObject);
            let scroll: *mut AnyObject = msg_send![web, scrollView];
            if let Some(scroll) = scroll.as_ref() {
                let _: () = msg_send![scroll, setContentInsetAdjustmentBehavior: NEVER];
            }
        }
    })?;
    Ok(())
}

/// Menu-bar icon: unread count, open the window, write a message, quit.
#[cfg(desktop)]
fn create_tray(app: &tauri::App) -> tauri::Result<()> {
    let tray = TrayIconBuilder::with_id(TRAY_ID);
    #[cfg(target_os = "macos")]
    let tray = tray.icon_templated(tauri::include_image!("icons/tray.png"));
    #[cfg(not(target_os = "macos"))]
    let tray = tray.icon(tauri::include_image!("icons/32x32.png"));
    tray.tooltip("Cloud Mail MCP")
        .menu(&tray_menu(app.handle(), None)?)
        // Windows: a click opens the window, a right-click the menu.
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_menu_event(|app, e| match e.id().as_ref() {
            "open" => show_main(app),
            "compose" => queue_open(app, serde_json::json!({ "mailto": "mailto:" })),
            "update" => updates::quit(app, true),
            "quit" => updates::quit(app, false),
            _ => {}
        })
        .on_tray_icon_event(|tray, e| {
            if let TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            }
            | TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = e
            {
                if !cfg!(target_os = "macos") {
                    show_main(tray.app_handle());
                }
            }
        })
        .build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(desktop)]
    let builder = builder
        // A second launch (on Windows also a link opened with the app) goes to the running app.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if argv.iter().any(|a| a == QUIT_ARG) {
                // After this hand-over from the other process is done.
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                    let quitting = app.clone();
                    let _ = app.run_on_main_thread(move || updates::quit(&quitting, false));
                });
                return;
            }
            handle_urls(app, urls_in(argv));
            show_main(app);
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Closing the window keeps the app running (menu bar, notification area), so
        // notifications continue.
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
                #[cfg(windows)]
                explain_tray_once(window.app_handle());
            }
        });
    let app = builder
        .plugin(tauri_plugin_deep_link::init())
        // Links are opened by open_link, also those inside emails, where no script may run.
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            #[cfg(desktop)]
            if std::env::args().any(|a| a == QUIT_ARG) {
                std::process::exit(0); // nothing was running
            }
            let config_dir = app.path().app_config_dir()?;
            app.manage(AppState {
                auth: Arc::new(Auth::new(config_dir)),
                sign_in_events: Mutex::new(None),
                notifier: Mutex::new(None),
                pending: Mutex::new(vec![]),
                #[cfg(windows)]
                update: Mutex::new(None),
            });

            create_window(app)?;
            #[cfg(desktop)]
            create_tray(app)?;

            // Links opened with the app. While running, and the one that launched it.
            #[cfg(any(target_os = "macos", mobile))]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let handle = app.handle().clone();
                app.deep_link()
                    .on_open_url(move |e| handle_urls(&handle, e.urls()));
                if let Ok(Some(urls)) = app.deep_link().get_current() {
                    handle_urls(app.handle(), urls);
                }
            }
            #[cfg(not(any(target_os = "macos", mobile)))]
            handle_urls(app.handle(), urls_in(std::env::args()));

            // Clicking a new-mail notification opens the message. (The Mac brings the app
            // forward by itself.)
            #[cfg(windows)]
            {
                use tauri_plugin_notification::NotificationExt;
                let handle = app.handle().clone();
                app.notification().on_action(move |a| {
                    let id = a
                        .notification()
                        .and_then(|n| n.extra().get("messageId"))
                        .and_then(serde_json::Value::as_i64);
                    match id {
                        Some(id) => queue_open(&handle, serde_json::json!({ "messageId": id })),
                        None => show_main(&handle),
                    }
                })?;
            }

            // Already signed in from last time: start notifications right away.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                #[cfg(debug_assertions)]
                if dev::sign_in(handle.clone()).await == Some(true) {
                    if let Some(w) = handle.get_webview_window("main") {
                        let _ = w.eval("location.reload()");
                    }
                }
                if handle.state::<AppState>().auth.session().await.signed_in {
                    start_notifier(&handle);
                }
            });
            #[cfg(debug_assertions)]
            tauri::async_runtime::spawn(dev::eval(app.handle().clone()));
            // Not in the Microsoft Store build: the Store updates the app itself.
            #[cfg(desktop)]
            if !cfg!(debug_assertions) && !cfg!(feature = "store") {
                updates::watch(app.handle().clone());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            session,
            sign_in,
            cancel_sign_in,
            access_token,
            refresh,
            sign_out,
            pending_open,
            save_download
        ])
        .build(tauri::generate_context!())
        .expect("error while building Cloud Mail MCP");

    app.run(|_app, _event| {
        // Clicking the Dock icon brings the window back.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { .. } = _event {
            show_main(_app);
        }
    });
}
