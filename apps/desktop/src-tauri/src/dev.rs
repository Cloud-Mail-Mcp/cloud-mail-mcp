//! Debug builds only (not in the released app): sign in without a browser, for trying the app
//! against a local test server.
//!
//!   CMCP_DEV_SIGN_IN='http://127.0.0.1:8898 cloud_mail_mcp_session=…' pnpm app:dev
//!
//! The browser session cookie approves the consent the way the panel does after "Sign in".

use crate::auth::Auth;
use reqwest::redirect::Policy;
use std::sync::Arc;

async fn consent(server: &str, cookie: &str, authorize: &str) -> Result<(), String> {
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
    http.get(back).send().await.map_err(|e| e.to_string())?;
    Ok(())
}

/// Some(true) when it signed in (the window should reload).
pub async fn sign_in(auth: Arc<Auth>) -> Option<bool> {
    let v = std::env::var("CMCP_DEV_SIGN_IN").ok()?;
    let (server, cookie) = v.split_once(' ')?;
    if auth.session().await.signed_in {
        return Some(false);
    }
    let (_keep, rx) = tokio::sync::oneshot::channel();
    let (s, c) = (server.to_string(), cookie.to_string());
    let result = auth
        .sign_in(
            server,
            move |url| {
                let url = url.to_string();
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = consent(&s, &c, &url).await {
                        eprintln!("dev sign-in: {e}");
                    }
                });
                Ok(())
            },
            rx,
        )
        .await;
    match result {
        Ok(_) => Some(true),
        Err(e) => {
            eprintln!("dev sign-in: {e}");
            Some(false)
        }
    }
}
