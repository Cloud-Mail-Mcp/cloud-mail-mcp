//! Automatic updates from GitHub Releases: checked at start and every 6 hours, downloaded in the
//! background.
//!
//! On a Mac the new app replaces the old one right away and starts the next time it opens. On
//! Windows the installer has to close the app, so it waits until the person quits, or chooses
//! "Restart to update" in the icon's menu: it never closes the app on a half-written message.

use tauri::AppHandle;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_updater::UpdaterExt;

/// A downloaded update waiting for the app to close.
#[cfg(windows)]
pub struct Ready {
    update: tauri_plugin_updater::Update,
    bytes: Vec<u8>,
}

fn notify(app: &AppHandle, title: &str, body: String) {
    let _ = app.notification().builder().title(title).body(body).show();
}

pub fn watch(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            if let Ok(updater) = app.updater() {
                if let Ok(Some(update)) = updater.check().await {
                    if take(&app, update).await {
                        return;
                    }
                }
            }
            tokio::time::sleep(std::time::Duration::from_secs(6 * 3600)).await;
        }
    });
}

#[cfg(not(windows))]
async fn take(app: &AppHandle, update: tauri_plugin_updater::Update) -> bool {
    if update.download_and_install(|_, _| {}, || {}).await.is_err() {
        return false;
    }
    notify(
        app,
        "Cloud Mail MCP updated",
        format!(
            "Version {} starts the next time you open the app.",
            update.version
        ),
    );
    true
}

#[cfg(windows)]
async fn take(app: &AppHandle, update: tauri_plugin_updater::Update) -> bool {
    use tauri::Manager;
    let Ok(bytes) = update.download(|_, _| {}, || {}).await else {
        return false;
    };
    let version = update.version.clone();
    *app.state::<crate::AppState>().update.lock().unwrap() = Some(Ready { update, bytes });
    if let (Some(tray), Ok(menu)) = (
        app.tray_by_id(crate::TRAY_ID),
        crate::tray_menu(app, Some(&version)),
    ) {
        let _ = tray.set_menu(Some(menu));
    }
    notify(
        app,
        "Cloud Mail MCP update ready",
        format!(
            "Version {version} installs when you quit the app, or right-click its icon next to the clock and choose Restart to update."
        ),
    );
    true
}

/// Quit, installing a waiting update on the way out (and opening the new version if `reopen`).
pub fn quit(app: &AppHandle, reopen: bool) {
    #[cfg(windows)]
    {
        use tauri::Manager;
        let ready = app.state::<crate::AppState>().update.lock().unwrap().take();
        if let Some(Ready { update, bytes }) = ready {
            // Starts the installer and ends this process; only returns if that failed.
            if update.restart_after_install(reopen).install(bytes).is_err() && reopen {
                notify(
                    app,
                    "Couldn't install the update",
                    "Cloud Mail MCP tries again the next time it starts.".into(),
                );
                return;
            }
        }
    }
    let _ = reopen;
    app.exit(0);
}
