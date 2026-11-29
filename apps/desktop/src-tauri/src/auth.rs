//! Signing in to a Cloud Mail MCP server as yourself (OAuth scope "account").
//!
//! The browser does the sign-in (the app never sees the password): authorization code + PKCE with
//! a loopback redirect (RFC 8252). The refresh token lives in the macOS Keychain; the access token
//! only in memory. Refresh tokens rotate, so refreshes are serialized behind one lock.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::PathBuf;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Mutex;

pub const CLIENT_NAME: &str = if cfg!(target_os = "macos") {
    "Cloud Mail MCP for Mac"
} else {
    "Cloud Mail MCP for Windows"
};
const KEYCHAIN_SERVICE: &str = "com.cloudmailmcp.desktop";
/// Registered once per server; the port is chosen per sign-in (loopback: any port is accepted).
const REGISTERED_REDIRECT: &str = "http://127.0.0.1/callback";

/// What the app remembers between launches (no secrets: those are in the Keychain).
#[derive(Default, Serialize, Deserialize, Clone)]
pub struct Config {
    /// The server's origin, e.g. "https://mail.example.com".
    pub server: Option<String>,
    /// OAuth client id this app registered with each server.
    #[serde(default)]
    pub clients: HashMap<String, String>,
}

#[derive(Clone, Deserialize)]
pub struct Endpoints {
    pub authorization_endpoint: String,
    pub token_endpoint: String,
    pub registration_endpoint: Option<String>,
    pub revocation_endpoint: Option<String>,
}

pub struct Inner {
    pub config: Config,
    config_path: PathBuf,
    access: Option<(String, Instant)>,
    endpoints: Option<(String, Endpoints)>,
}

pub struct Auth {
    pub inner: Mutex<Inner>,
    pub http: reqwest::Client,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub server: Option<String>,
    pub signed_in: bool,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    refresh_token: String,
    expires_in: u64,
}

/// A failed token request: `signed_out` when the server says the sign-in is no longer valid.
pub struct TokenError {
    pub message: String,
    pub signed_out: bool,
}

// ─────────── small helpers ───────────

fn random_b64(n: usize) -> String {
    let mut buf = vec![0u8; n];
    getrandom::getrandom(&mut buf).expect("system random number generator");
    URL_SAFE_NO_PAD.encode(buf)
}

fn keychain(server: &str) -> Option<keyring::Entry> {
    keyring::Entry::new(KEYCHAIN_SERVICE, server).ok()
}
pub fn saved_refresh(server: &str) -> Option<String> {
    keychain(server)?.get_password().ok()
}
fn save_refresh(server: &str, token: &str) -> Result<(), String> {
    keychain(server)
        .ok_or("Couldn't open the Keychain.")?
        .set_password(token)
        .map_err(|e| format!("Couldn't save your sign-in in the Keychain: {e}"))
}
fn forget_refresh(server: &str) {
    if let Some(k) = keychain(server) {
        let _ = k.delete_credential();
    }
}

/// "mail.example.com" or "https://mail.example.com/admin/" → "https://mail.example.com".
/// Plain http is only accepted for this computer (tokens must not travel unencrypted).
pub fn normalize_server(input: &str) -> Result<String, String> {
    let mut v = input.trim().to_string();
    if !v.starts_with("http://") && !v.starts_with("https://") {
        v = format!("https://{v}");
    }
    let u = url::Url::parse(&v).map_err(|_| "That isn't a server address.".to_string())?;
    let host = u.host_str().unwrap_or_default();
    if u.scheme() == "http" && !matches!(host, "localhost" | "127.0.0.1" | "[::1]") {
        return Err("Use the server's https:// address.".into());
    }
    Ok(u.origin().ascii_serialization())
}

const PAGE: &str = r#"<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cloud Mail MCP</title>
<style>body{font:16px/1.5 system-ui,sans-serif;background:#f6f7f9;color:#111;display:grid;place-items:center;min-height:100vh;margin:0;padding:16px}
main{max-width:440px;background:#fff;border:1px solid #e3e5e8;border-radius:12px;padding:28px}h1{font-size:20px;margin:0 0 8px}p{margin:0;color:#444}
@media(prefers-color-scheme:dark){body{background:#0f1115;color:#eee}main{background:#181b21;border-color:#2a2e36}p{color:#bbb}}</style></head>
<body><main><h1>{title}</h1><p>{text}</p></main></body></html>"#;

fn page(title: &str, text: &str) -> String {
    let esc = |s: &str| {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
    };
    PAGE.replace("{title}", &esc(title))
        .replace("{text}", &esc(text))
}

/// Wait for the browser to come back to http://127.0.0.1:<port>/callback?code=…&state=…
async fn wait_for_code(listener: TcpListener, state: &str) -> Result<String, String> {
    loop {
        let (mut sock, _) = listener.accept().await.map_err(|e| e.to_string())?;
        let mut buf = vec![0u8; 8192];
        let n = sock.read(&mut buf).await.unwrap_or(0);
        let req = String::from_utf8_lossy(&buf[..n]);
        let target = req
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .unwrap_or("/");
        let parsed = url::Url::parse(&format!("http://127.0.0.1{target}")).ok();
        let Some(u) = parsed.filter(|u| u.path() == "/callback") else {
            let _ = sock
                .write_all(
                    b"HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
                )
                .await;
            continue; // e.g. /favicon.ico
        };
        let q: HashMap<String, String> = u.query_pairs().into_owned().collect();
        let (outcome, html) = if q.get("state").map(String::as_str) != Some(state) {
            (
                Err("The sign-in didn't match this app's request. Try again.".to_string()),
                page(
                    "Something went wrong",
                    "Go back to Cloud Mail MCP and try signing in again.",
                ),
            )
        } else if let Some(err) = q.get("error") {
            let msg = if err == "access_denied" {
                "cancelled".to_string()
            } else {
                q.get("error_description")
                    .cloned()
                    .unwrap_or_else(|| err.clone())
            };
            (
                Err(msg),
                page(
                    "Not signed in",
                    "You can close this tab and go back to Cloud Mail MCP.",
                ),
            )
        } else if let Some(code) = q.get("code") {
            (
                Ok(code.clone()),
                page(
                    "You're signed in",
                    "You can close this tab and go back to Cloud Mail MCP.",
                ),
            )
        } else {
            continue;
        };
        let resp = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\ncache-control: no-store\r\nconnection: close\r\n\r\n{}",
            html.len(),
            html
        );
        let _ = sock.write_all(resp.as_bytes()).await;
        let _ = sock.shutdown().await;
        return outcome;
    }
}

impl Auth {
    pub fn new(config_dir: PathBuf) -> Self {
        let config_path = config_dir.join("config.json");
        let config = std::fs::read(&config_path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        let http = reqwest::Client::builder()
            .user_agent(format!("{CLIENT_NAME}/{}", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(15))
            .build()
            .expect("HTTP client");
        Auth {
            inner: Mutex::new(Inner {
                config,
                config_path,
                access: None,
                endpoints: None,
            }),
            http,
        }
    }

    pub async fn session(&self) -> Session {
        let i = self.inner.lock().await;
        let server = i.config.server.clone();
        let signed_in = server.as_deref().and_then(saved_refresh).is_some();
        Session { server, signed_in }
    }

    pub async fn server(&self) -> Option<String> {
        self.inner.lock().await.config.server.clone()
    }

    async fn discover(&self, server: &str) -> Result<Endpoints, String> {
        let r = self
            .http
            .get(format!("{server}/.well-known/oauth-authorization-server"))
            .send()
            .await
            .map_err(|_| {
                format!("Couldn't reach {server}. Check the address and your connection.")
            })?;
        if !r.status().is_success() {
            return Err(format!(
                "{server} doesn't look like a Cloud Mail MCP server."
            ));
        }
        r.json::<Endpoints>()
            .await
            .map_err(|_| format!("{server} doesn't look like a Cloud Mail MCP server."))
    }

    async fn endpoints(&self, i: &mut Inner, server: &str) -> Result<Endpoints, String> {
        if let Some((s, e)) = &i.endpoints {
            if s == server {
                return Ok(e.clone());
            }
        }
        let e = self.discover(server).await?;
        i.endpoints = Some((server.to_string(), e.clone()));
        Ok(e)
    }

    fn save_config(i: &Inner) {
        if let Some(dir) = i.config_path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(b) = serde_json::to_vec_pretty(&i.config) {
            let _ = std::fs::write(&i.config_path, b);
        }
    }

    async fn register(&self, ep: &Endpoints, server: &str) -> Result<String, String> {
        let reg = ep
            .registration_endpoint
            .clone()
            .ok_or("This server doesn't let apps register. Update Cloud Mail MCP on the server.")?;
        let r = self
            .http
            .post(reg)
            .json(&serde_json::json!({
                "client_name": CLIENT_NAME,
                "client_uri": "https://cloudmailmcp.com",
                "redirect_uris": [REGISTERED_REDIRECT],
                "grant_types": ["authorization_code", "refresh_token"],
                "response_types": ["code"],
                "token_endpoint_auth_method": "none",
                "scope": "account",
            }))
            .send()
            .await
            .map_err(|_| format!("Couldn't reach {server}."))?;
        if !r.status().is_success() {
            return Err(format!("{server} didn't accept this app ({}).", r.status()));
        }
        let v: serde_json::Value = r.json().await.map_err(|e| e.to_string())?;
        v["client_id"]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| "The server's answer had no client id.".to_string())
    }

    async fn token_request(
        &self,
        token_endpoint: &str,
        form: &[(&str, &str)],
    ) -> Result<TokenResponse, TokenError> {
        let r = self
            .http
            .post(token_endpoint)
            .form(form)
            .send()
            .await
            .map_err(|_| TokenError {
                message: "Couldn't reach the server.".into(),
                signed_out: false,
            })?;
        if r.status().is_success() {
            return r.json::<TokenResponse>().await.map_err(|e| TokenError {
                message: e.to_string(),
                signed_out: false,
            });
        }
        let status = r.status();
        let v: serde_json::Value = r.json().await.unwrap_or_default();
        let code = v["error"].as_str().unwrap_or_default();
        Err(TokenError {
            message: v["error_description"]
                .as_str()
                .map(str::to_string)
                .unwrap_or_else(|| format!("The server answered {status}.")),
            signed_out: matches!(code, "invalid_grant" | "invalid_client"),
        })
    }

    /// The whole browser sign-in. `open` opens a URL in the person's browser; `cancel` resolves
    /// when they press Cancel.
    pub async fn sign_in(
        &self,
        server: &str,
        open: impl FnOnce(&str) -> Result<(), String>,
        cancel: tokio::sync::oneshot::Receiver<()>,
    ) -> Result<Session, String> {
        let server = normalize_server(server)?;
        let ep = self.discover(&server).await?;
        let client_id = {
            let saved = self.inner.lock().await.config.clients.get(&server).cloned();
            match saved {
                Some(id) => id,
                None => {
                    let id = self.register(&ep, &server).await?;
                    let mut i = self.inner.lock().await;
                    i.config.clients.insert(server.clone(), id.clone());
                    Self::save_config(&i);
                    id
                }
            }
        };

        let verifier = random_b64(32);
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let state = random_b64(16);
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| e.to_string())?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let redirect = format!("http://127.0.0.1:{port}/callback");
        let mut url = url::Url::parse(&ep.authorization_endpoint).map_err(|e| e.to_string())?;
        url.query_pairs_mut()
            .append_pair("response_type", "code")
            .append_pair("client_id", &client_id)
            .append_pair("redirect_uri", &redirect)
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("scope", "account")
            .append_pair("state", &state);
        open(url.as_str())?;

        let code = tokio::select! {
            r = wait_for_code(listener, &state) => r,
            _ = cancel => Err("cancelled".to_string()),
            _ = tokio::time::sleep(Duration::from_secs(15 * 60)) =>
                Err("Signing in took too long. Try again.".to_string()),
        };
        let code = match code {
            Ok(c) => c,
            Err(e) => {
                if e == "cancelled" {
                    // The server may have forgotten this app (e.g. a new database): register
                    // afresh next time.
                    let mut i = self.inner.lock().await;
                    i.config.clients.remove(&server);
                    Self::save_config(&i);
                }
                return Err(e);
            }
        };
        let t = self
            .token_request(
                &ep.token_endpoint,
                &[
                    ("grant_type", "authorization_code"),
                    ("client_id", &client_id),
                    ("code", &code),
                    ("code_verifier", &verifier),
                    ("redirect_uri", &redirect),
                ],
            )
            .await
            .map_err(|e| e.message)?;
        save_refresh(&server, &t.refresh_token)?;
        let mut i = self.inner.lock().await;
        if let Some(old) = i.config.server.clone().filter(|s| s != &server) {
            forget_refresh(&old); // one server at a time
        }
        i.config.server = Some(server.clone());
        i.access = Some((
            t.access_token,
            Instant::now() + Duration::from_secs(t.expires_in),
        ));
        i.endpoints = Some((server.clone(), ep));
        Self::save_config(&i);
        Ok(Session {
            server: Some(server),
            signed_in: true,
        })
    }

    /// A valid access token, refreshing it when it's about to expire. None: signed out.
    pub async fn access_token(&self) -> Result<Option<String>, String> {
        let mut i = self.inner.lock().await;
        if let Some((t, exp)) = &i.access {
            if *exp > Instant::now() + Duration::from_secs(60) {
                return Ok(Some(t.clone()));
            }
        }
        self.refresh_locked(&mut i).await
    }

    /// Force a refresh (after a 401). Ok(false): signed out.
    pub async fn refresh(&self, failed: Option<&str>) -> Result<bool, String> {
        let mut i = self.inner.lock().await;
        // Another request already refreshed since `failed` was handed out: use that one.
        if let (Some(f), Some((t, exp))) = (failed, &i.access) {
            if t != f && *exp > Instant::now() + Duration::from_secs(60) {
                return Ok(true);
            }
        }
        i.access = None;
        Ok(self.refresh_locked(&mut i).await?.is_some())
    }

    async fn refresh_locked(&self, i: &mut Inner) -> Result<Option<String>, String> {
        let Some(server) = i.config.server.clone() else {
            return Ok(None);
        };
        let Some(rt) = saved_refresh(&server) else {
            return Ok(None);
        };
        let Some(client_id) = i.config.clients.get(&server).cloned() else {
            return Ok(None);
        };
        let ep = self.endpoints(i, &server).await?;
        match self
            .token_request(
                &ep.token_endpoint,
                &[
                    ("grant_type", "refresh_token"),
                    ("client_id", &client_id),
                    ("refresh_token", &rt),
                ],
            )
            .await
        {
            Ok(t) => {
                save_refresh(&server, &t.refresh_token)?;
                i.access = Some((
                    t.access_token.clone(),
                    Instant::now() + Duration::from_secs(t.expires_in),
                ));
                Ok(Some(t.access_token))
            }
            Err(e) if e.signed_out => {
                forget_refresh(&server);
                i.access = None;
                Ok(None)
            }
            Err(e) => Err(e.message),
        }
    }

    /// Sign out on the server (revoke) and forget the sign-in here.
    pub async fn sign_out(&self) {
        let mut i = self.inner.lock().await;
        i.access = None;
        let Some(server) = i.config.server.clone() else {
            return;
        };
        if let (Some(rt), Some(client_id)) = (
            saved_refresh(&server),
            i.config.clients.get(&server).cloned(),
        ) {
            if let Ok(ep) = self.endpoints(&mut i, &server).await {
                if let Some(rev) = ep.revocation_endpoint {
                    let _ = self
                        .http
                        .post(rev)
                        .form(&[("token", rt.as_str()), ("client_id", client_id.as_str())])
                        .send()
                        .await;
                }
            }
        }
        forget_refresh(&server);
    }
}
