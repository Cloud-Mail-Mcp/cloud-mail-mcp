//! Debug builds only (not in the released app): sign in without a browser, for trying the app
//! against a local test server.
//!
//!   CMCP_DEV_SIGN_IN='http://127.0.0.1:8898 cloud_mail_mcp_session=…' pnpm app:dev
//!
//! The browser session cookie approves the consent the way the panel does after "Sign in"; the
//! link back is opened through macOS, so it arrives through the app's registered scheme.

use crate::auth::{Auth, SignInEvent};
use reqwest::redirect::Policy;
use std::sync::Arc;

/// Approve the sign-in; returns the com.cloudmailmcp.desktop: link the browser would open.
async fn consent(server: &str, cookie: &str, authorize: &str) -> Result<String, String> {
    let http = reqwest::Client::builder()
        .redirect(Policy::none())
        .build()
        .map_err(|e| e.to_string())?;
    let r = http
        .get(authorize)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let location = r
        .headers()
        .get("location")
        .and_then(|v| v.to_str().ok())
        .ok_or("no consent redirect")?
        .to_string();
    let request = url::Url::parse(&format!("{server}{location}"))
        .map_err(|e| e.to_string())?
        .query_pairs()
        .find(|(k, _)| k == "request")
        .map(|(_, v)| v.into_owned())
        .ok_or("no consent request")?;
    let v: serde_json::Value = http
        .post(format!("{server}/api/v1/oauth/requests/{request}"))
        .header("cookie", cookie)
        .json(&serde_json::json!({ "decision": "sign_in" }))
        .send()
        .await
        .map_err(|e| e.to_string())?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    let back = v["redirect"]
        .as_str()
        .ok_or(format!("consent refused: {v}"))?;
    Ok(back.to_string())
}

/// Some(true) when it signed in (the window should reload).
pub async fn sign_in(app: tauri::AppHandle) -> Option<bool> {
    use tauri::Manager;
    let auth: Arc<Auth> = app.state::<crate::AppState>().auth.clone();
    let v = std::env::var("CMCP_DEV_SIGN_IN").ok()?;
    let (server, cookie) = v.split_once(' ')?;
    if auth.session().await.signed_in {
        return Some(false);
    }
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    // Where the app's link handler sends com.cloudmailmcp.desktop: links (see lib.rs).
    *app.state::<crate::AppState>()
        .sign_in_events
        .lock()
        .unwrap() = Some(tx.clone());
    let (s, c) = (server.to_string(), cookie.to_string());
    let result = auth
        .sign_in(
            server,
            move |url| {
                let url = url.to_string();
                tauri::async_runtime::spawn(async move {
                    match consent(&s, &c, &url).await {
                        Ok(link) => {
                            // Hand the link to the system, as the browser does, so it comes back
                            // through the app's registered scheme (the real path).
                            #[cfg(target_os = "macos")]
                            let opened = std::process::Command::new("open")
                                .arg(&link)
                                .status()
                                .is_ok();
                            #[cfg(not(target_os = "macos"))]
                            let opened = false;
                            if !opened {
                                let _ = tx.send(SignInEvent::Callback(link));
                            }
                        }
                        Err(e) => {
                            eprintln!("dev sign-in: {e}");
                            let _ = tx.send(SignInEvent::Cancel);
                        }
                    }
                });
                Ok(())
            },
            rx,
        )
        .await;
    *app.state::<crate::AppState>()
        .sign_in_events
        .lock()
        .unwrap() = None;
    match result {
        Ok(_) => Some(true),
        Err(e) => {
            eprintln!("dev sign-in: {e}");
            Some(false)
        }
    }
}

/// CMCP_DEV_EVAL='<javascript>' runs in the window a few seconds after the start, for trying what
/// a click does without clicking.
pub async fn eval(app: tauri::AppHandle) {
    use tauri::Manager;
    let Ok(js) = std::env::var("CMCP_DEV_EVAL") else {
        return;
    };
    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.eval(js);
    }
}
