# Cloud Mail MCP for Mac

A desktop window onto your own Cloud Mail MCP server, built with [Tauri 2](https://tauri.app).
It runs the same panel as the server's `/admin` (`apps/admin`, built with `--mode desktop`) and
talks to the server's `/api/v1` as the person who signed in. Mail passwords stay on the server;
the app never talks to IMAP or SMTP itself.

What the app adds to the panel:

- **Sign-in through the browser.** OAuth with the `account` scope and PKCE. The browser comes
  back to the app through its own scheme, `com.cloudmailmcp.desktop:/callback` (RFC 8252 §7.1),
  not a loopback address: many hosting firewalls refuse requests with an `http://127.0.0.1` URL
  in them. The refresh token is kept in the Keychain. Each sign-in appears under Settings → Signed-in apps, where it can be signed out.
- **New-mail notifications and the unread count** in the menu bar and on the Dock, also while the
  window is closed. They come from the live stream (`/api/v1/events`) and the change feed
  (`/api/v1/mail/changes`).
- **mailto: links** open the New message dialog.
- **Downloads** are saved in ~/Downloads and shown in Finder.
- **Updates** install themselves from GitHub Releases (the `desktop-latest` feed).

## Build and run

Needs Rust (`rustup`, with the `aarch64-apple-darwin` and `x86_64-apple-darwin` targets), Node 22
and pnpm.

```sh
pnpm --filter @cloud-mail-mcp/desktop app:dev     # window with the panel's dev server (hot reload)
pnpm --filter @cloud-mail-mcp/desktop app:build   # universal .app and .dmg (needs the updater key)
```

A local build without the updater key fails only at the last step, signing the update archive.
The `.app` it built is in `src-tauri/target/<profile>/bundle/macos/` and works.

### Signing in without a browser (debug builds only)

To try the app against a local test server, debug builds can approve the sign-in themselves with
a browser session cookie from that server:

```sh
pnpm --filter @cloud-mail-mcp/desktop tauri build --debug --bundles app
CMCP_DEV_SIGN_IN='http://127.0.0.1:8787 cloud_mail_mcp_session=…' \
  "src-tauri/target/debug/bundle/macos/Cloud Mail MCP.app/Contents/MacOS/cloud-mail-mcp-desktop"
```

It opens the link back through macOS, so it takes the same path as a real sign-in; that's why it
needs the bundled app. Quit any other copy of the app first. Afterwards, run
`lsregister -u` on the debug bundle so links go to the installed app again (`lsregister` is in
`/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/`).

Release builds don't contain this.

## Tests

```sh
cd src-tauri
cargo test                       # address checks; the sign-in test is skipped
CMCP_TEST_SERVER=http://127.0.0.1:8787 CMCP_TEST_COOKIE='cloud_mail_mcp_session=…' cargo test
```

With a running server and a session cookie on it, `tests/sign_in.rs` goes through the real
sign-in: registration, consent, code exchange, the Keychain, refresh, an `/api/v1` call and
sign-out. Use a test server: the test signs in and out as that person.

## Releases

`.github/workflows/desktop.yml` builds on macOS. Push a tag `desktop-vX.Y.Z` that matches the
version in `src-tauri/tauri.conf.json` to publish "Cloud Mail MCP for Mac X.Y.Z" and point the
update feed at it. Desktop releases are never marked "latest", because the server's installer
and its update checks use the repository's latest release. See the workflow file for the
secrets it needs.
