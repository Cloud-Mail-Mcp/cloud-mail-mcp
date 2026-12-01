//! The app's sign-in against a real Cloud Mail MCP server: register, browser consent (done here
//! over HTTP, the way the panel does it), the com.cloudmailmcp.desktop: link back, the Keychain,
//! refresh, an /api/v1 call, sign-out.
//!
//! Needs a running server and a signed-in browser session on it:
//!   CMCP_TEST_SERVER=http://127.0.0.1:8898 CMCP_TEST_COOKIE='cmcp_session=…' cargo test
//! Skipped when they aren't set.

use cloud_mail_mcp_desktop_lib::auth::{Auth, SignInEvent};
use reqwest::redirect::Policy;

fn env() -> Option<(String, String)> {
    Some((
        std::env::var("CMCP_TEST_SERVER").ok()?,
        std::env::var("CMCP_TEST_COOKIE").ok()?,
    ))
}

/// What the person's browser does: open the authorize URL, land on the consent page, press
/// "Sign in", and open the com.cloudmailmcp.desktop: link it's sent back with (handed to the app).
async fn consent(
    server: String,
    cookie: String,
    authorize: String,
    app: tokio::sync::mpsc::UnboundedSender<SignInEvent>,
) -> Result<(), String> {
    let http = reqwest::Client::builder()
        .redirect(Policy::none())
        .build()
        .unwrap();
    let r = http
        .get(&authorize)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let location = r.headers()["location"].to_str().unwrap().to_string();
    let request = url::Url::parse(&format!("{server}{location}"))
        .unwrap()
        .query_pairs()
        .find(|(k, _)| k == "request")
        .map(|(_, v)| v.into_owned())
        .ok_or(format!("no consent request in {location}"))?;
    let view: serde_json::Value = http
        .get(format!("{server}/api/v1/oauth/requests/{request}"))
        .header("cookie", &cookie)
        .send()
        .await
        .map_err(|e| e.to_string())?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    assert_eq!(view["request"]["kind"], "account", "{view}");
    let decided: serde_json::Value = http
        .post(format!("{server}/api/v1/oauth/requests/{request}"))
        .header("cookie", &cookie)
        .json(&serde_json::json!({ "decision": "sign_in" }))
        .send()
        .await
        .map_err(|e| e.to_string())?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    let back = decided["redirect"].as_str().ok_or(format!("{decided}"))?;
    assert!(
        back.starts_with("com.cloudmailmcp.desktop:/callback?"),
        "{back}"
    );
    // A link from some other sign-in (wrong state) is ignored; the real one completes it.
    let _ = app.send(SignInEvent::Callback(
        "com.cloudmailmcp.desktop:/callback?code=x&state=someone-else".into(),
    ));
    let _ = app.send(SignInEvent::Callback(back.to_string()));
    Ok(())
}

#[tokio::test]
async fn sign_in_refresh_sign_out() {
    let Some((server, cookie)) = env() else {
        eprintln!("CMCP_TEST_SERVER / CMCP_TEST_COOKIE not set: skipped");
        return;
    };
    let dir = std::env::temp_dir().join(format!("cmcp-desktop-test-{}", std::process::id()));
    let auth = Auth::new(dir.clone());
    assert!(!auth.session().await.signed_in);

    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let (s, c) = (server.clone(), cookie.clone());
    let browser = std::sync::Arc::new(std::sync::Mutex::new(None));
    let slot = browser.clone();
    let session = auth
        .sign_in(
            &server,
            move |authorize| {
                *slot.lock().unwrap() =
                    Some(tokio::spawn(consent(s, c, authorize.to_string(), tx)));
                Ok(())
            },
            rx,
        )
        .await
        .expect("sign in");
    let task = browser.lock().unwrap().take().unwrap();
    task.await.unwrap().expect("browser side");
    assert!(session.signed_in);
    assert_eq!(session.server.as_deref(), Some(server.as_str()));
    assert!(
        auth.session().await.signed_in,
        "refresh token is in the Keychain"
    );
    let saved = std::fs::read_to_string(dir.join("config.json")).unwrap();
    assert!(saved.contains(&server), "{saved}");

    // The token works on /api/v1 and is a device of this person.
    let token = auth.access_token().await.unwrap().expect("access token");
    assert!(token.starts_with("cmcp_ut_"));
    let me: serde_json::Value = auth
        .http
        .get(format!("{server}/api/v1/auth/me"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(me["user"]["email"], "alex@example.com", "{me}");
    let changes = auth
        .http
        .get(format!("{server}/api/v1/mail/changes"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(changes.status(), 200);

    // A forced refresh (after a 401) gives a new token; the old one stops working.
    assert!(auth.refresh(Some(&token)).await.unwrap());
    let fresh = auth.access_token().await.unwrap().unwrap();
    assert_ne!(fresh, token);
    // A second caller holding the old token doesn't refresh again.
    assert!(auth.refresh(Some(&token)).await.unwrap());
    assert_eq!(auth.access_token().await.unwrap().unwrap(), fresh);

    // Signing out revokes on the server and forgets the Keychain entry.
    auth.sign_out().await;
    assert!(!auth.session().await.signed_in);
    assert_eq!(auth.access_token().await.unwrap(), None);
    let after = auth
        .http
        .get(format!("{server}/api/v1/auth/me"))
        .bearer_auth(&fresh)
        .send()
        .await
        .unwrap();
    assert_eq!(after.status(), 401, "signed-out token still works");

    // A second sign-in reuses the registered app (no new registration needed).
    let saved = std::fs::read_to_string(dir.join("config.json")).unwrap();
    assert!(saved.contains("\"apps\""), "{saved}");
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn cancel_in_the_app() {
    let Some((server, _)) = env() else { return };
    let auth =
        Auth::new(std::env::temp_dir().join(format!("cmcp-desktop-cancel-{}", std::process::id())));
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let err = auth
        .sign_in(
            &server,
            move |_| {
                let _ = tx.send(SignInEvent::Cancel);
                Ok(())
            },
            rx,
        )
        .await
        .err();
    assert_eq!(err.as_deref(), Some("cancelled"));
    assert!(!auth.session().await.signed_in);
}

#[test]
fn server_addresses() {
    use cloud_mail_mcp_desktop_lib::auth::normalize_server;
    assert_eq!(
        normalize_server("mail.example.com").unwrap(),
        "https://mail.example.com"
    );
    assert_eq!(
        normalize_server(" https://mail.example.com/admin/ ").unwrap(),
        "https://mail.example.com"
    );
    assert_eq!(
        normalize_server("http://127.0.0.1:8787/x").unwrap(),
        "http://127.0.0.1:8787"
    );
    assert_eq!(
        normalize_server("http://localhost:3000").unwrap(),
        "http://localhost:3000"
    );
    assert!(
        normalize_server("http://mail.example.com").is_err(),
        "plain http off this computer"
    );
    assert!(normalize_server("not a url at all ::").is_err());
}
