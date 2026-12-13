//! New-mail notifications and the unread count, while the app runs (window open or not).
//!
//! Listens to the server's live stream (GET /api/v1/events). On "mail" it asks
//! GET /api/v1/mail/changes what changed and notifies about new unread mail in an inbox. The
//! unread count (inboxes) goes on the menu-bar icon and the Dock (Windows: the taskbar). If the stream can't be held
//! open (a proxy that buffers), it falls back to checking every minute.

use crate::auth::Auth;
use futures_util::StreamExt;
use serde::Deserialize;
use std::collections::{HashSet, VecDeque};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;

#[derive(Deserialize)]
struct Address {
    name: Option<String>,
    email: String,
}

#[derive(Deserialize)]
struct Summary {
    id: i64,
    folders: Vec<String>,
    subject: Option<String>,
    from: Option<Address>,
    date: String,
    unread: bool,
}

#[derive(Deserialize)]
struct Changes {
    cursor: String,
    reset: bool,
    changed: Vec<Summary>,
    more: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Folder {
    role: Option<String>,
    unread_count: i64,
}

#[derive(Deserialize)]
struct Folders {
    folders: Vec<Folder>,
}

enum Fetch<T> {
    Ok(T),
    SignedOut,
    Failed,
}

struct Notifier {
    app: AppHandle,
    auth: Arc<Auth>,
    cursor: Option<String>,
    /// Recently notified message ids (so a message is announced once).
    seen: VecDeque<i64>,
    seen_set: HashSet<i64>,
}

impl Notifier {
    async fn get<T: for<'de> Deserialize<'de>>(&self, path: &str) -> Fetch<T> {
        for attempt in 0..2 {
            let Ok(Some(token)) = self.auth.access_token().await else {
                return Fetch::SignedOut;
            };
            let Some(server) = self.auth.server().await else {
                return Fetch::SignedOut;
            };
            let r = match self
                .auth
                .http
                .get(format!("{server}/api/v1{path}"))
                .bearer_auth(&token)
                .timeout(Duration::from_secs(30))
                .send()
                .await
            {
                Ok(r) => r,
                Err(_) => return Fetch::Failed,
            };
            if r.status() == reqwest::StatusCode::UNAUTHORIZED && attempt == 0 {
                match self.auth.refresh(Some(&token)).await {
                    Ok(true) => continue,
                    Ok(false) => return Fetch::SignedOut,
                    Err(_) => return Fetch::Failed,
                }
            }
            if !r.status().is_success() {
                return Fetch::Failed;
            }
            return r.json::<T>().await.map(Fetch::Ok).unwrap_or(Fetch::Failed);
        }
        Fetch::Failed
    }

    fn remember(&mut self, id: i64) -> bool {
        if !self.seen_set.insert(id) {
            return false;
        }
        self.seen.push_back(id);
        if self.seen.len() > 2000 {
            if let Some(old) = self.seen.pop_front() {
                self.seen_set.remove(&old);
            }
        }
        true
    }

    /// Read every change since the cursor; notify about new unread inbox mail. False: signed out.
    async fn drain(&mut self, announce: bool) -> bool {
        let mut fresh: Vec<Summary> = vec![];
        loop {
            let path = match &self.cursor {
                Some(c) => format!("/mail/changes?cursor={}", urlencode(c)),
                None => "/mail/changes".to_string(),
            };
            let page: Changes = match self.get(&path).await {
                Fetch::Ok(p) => p,
                Fetch::SignedOut => return false,
                Fetch::Failed => return true,
            };
            self.cursor = Some(page.cursor);
            if page.reset {
                break; // first look, or away too long: nothing to announce
            }
            let day_ago = chrono::Utc::now() - chrono::Duration::hours(24);
            for m in page.changed {
                let recent = chrono::DateTime::parse_from_rfc3339(&m.date)
                    .map(|d| d > day_ago)
                    .unwrap_or(false);
                let inbox = m.folders.iter().any(|f| f.eq_ignore_ascii_case("INBOX"));
                if m.unread && inbox && recent && self.remember(m.id) {
                    fresh.push(m);
                }
            }
            if !page.more {
                break;
            }
        }
        // On a phone this only runs while the app is open, with the mail already on screen.
        if announce && cfg!(desktop) && !fresh.is_empty() {
            self.announce(&fresh);
        }
        self.update_unread().await;
        true
    }

    fn announce(&self, fresh: &[Summary]) {
        #[cfg(debug_assertions)]
        eprintln!(
            "notify: {} new: {:?}",
            fresh.len(),
            fresh.iter().map(|m| m.subject.clone()).collect::<Vec<_>>()
        );
        let n = self.app.notification();
        if fresh.len() > 3 {
            let _ = n
                .builder()
                .title("Cloud Mail MCP")
                .body(format!("{} new messages", fresh.len()))
                .show();
            return;
        }
        for m in fresh {
            let from = m
                .from
                .as_ref()
                .map(|a| {
                    a.name
                        .clone()
                        .filter(|s| !s.is_empty())
                        .unwrap_or(a.email.clone())
                })
                .unwrap_or_else(|| "New message".into());
            let subject = m
                .subject
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or("(no subject)".into());
            let _ = n
                .builder()
                .title(from)
                .body(subject)
                .extra("messageId", m.id)
                .show();
        }
    }

    async fn update_unread(&self) {
        let Fetch::Ok(f) = self.get::<Folders>("/mail/folders").await else {
            return;
        };
        let unread: i64 = f
            .folders
            .iter()
            .filter(|f| f.role.as_deref() == Some("inbox"))
            .map(|f| f.unread_count)
            .sum();
        #[cfg(debug_assertions)]
        eprintln!("unread: {unread}");
        crate::set_unread(&self.app, unread);
    }

    /// Hold the live stream open; returns when it ends. False: signed out.
    async fn listen(&mut self) -> Result<(), bool> {
        let Ok(Some(token)) = self.auth.access_token().await else {
            return Err(false);
        };
        let Some(server) = self.auth.server().await else {
            return Err(false);
        };
        let r = self
            .auth
            .http
            .get(format!("{server}/api/v1/events"))
            .bearer_auth(&token)
            .header("accept", "text/event-stream")
            .send()
            .await
            .map_err(|_| true)?;
        if r.status() == reqwest::StatusCode::UNAUTHORIZED {
            return match self.auth.refresh(Some(&token)).await {
                Ok(false) => Err(false),
                _ => Err(true),
            };
        }
        if !r.status().is_success() {
            return Err(true);
        }
        let mut stream = r.bytes_stream();
        let mut buf = String::new();
        loop {
            // The server sends a keep-alive every 25 s; silence for longer means a dead connection.
            let chunk = match tokio::time::timeout(Duration::from_secs(70), stream.next()).await {
                Ok(Some(Ok(c))) => c,
                _ => return Ok(()),
            };
            buf.push_str(&String::from_utf8_lossy(&chunk));
            while let Some(end) = buf.find("\n\n") {
                let event: String = buf.drain(..end + 2).collect();
                if event.lines().any(|l| l.trim() == "event: mail") && !self.drain(true).await {
                    return Err(false);
                }
            }
        }
    }
}

fn urlencode(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

/// Runs until signed out (or the task is aborted on sign-out / switching servers).
pub async fn run(app: AppHandle, auth: Arc<Auth>) {
    let mut n = Notifier {
        app,
        auth,
        cursor: None,
        seen: VecDeque::new(),
        seen_set: HashSet::new(),
    };
    if !n.drain(false).await {
        return;
    }
    let mut backoff = Duration::from_secs(2);
    loop {
        let started = std::time::Instant::now();
        match n.listen().await {
            Err(false) => break, // signed out
            _ => {
                // Catch up on anything missed while (re)connecting, then reconnect.
                if !n.drain(true).await {
                    break;
                }
                if started.elapsed() > Duration::from_secs(60) {
                    backoff = Duration::from_secs(2);
                } else {
                    backoff = (backoff * 2).min(Duration::from_secs(60));
                }
                tokio::time::sleep(backoff).await;
            }
        }
    }
    crate::set_unread(&n.app, 0);
    // Tell the window it's signed out (it shows the sign-in screen on its next request).
    if let Some(w) = n.app.get_webview_window("main") {
        let _ = w.eval("window.dispatchEvent(new Event('cmcp-signed-out'))");
    }
}
