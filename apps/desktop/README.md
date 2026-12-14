# Cloud Mail MCP for Mac, Windows and iPhone

A window onto your own Cloud Mail MCP server, built with [Tauri 2](https://tauri.app).
It runs the same panel as the server's `/admin` (`apps/admin`, built with `--mode desktop`) and
talks to the server's `/api/v1` as the person who signed in. Mail passwords stay on the server;
the app never talks to IMAP or SMTP itself.

What the app adds to the panel:

- **Sign-in through the browser.** OAuth with the `account` scope and PKCE. The browser comes
  back to the app through its own scheme, `com.cloudmailmcp.desktop:/callback` (RFC 8252 §7.1),
  not a loopback address: many hosting firewalls refuse requests with an `http://127.0.0.1` URL
  in them. The refresh token is kept in the Keychain (Windows: Credential
  Manager). Each sign-in appears under Settings → Signed-in apps, where it can be signed out.
- **New-mail notifications and the unread count** in the menu bar and on the Dock (Windows: on the
  taskbar button, with a dot on the icon next to the clock), also while the window is closed. They come from the live stream (`/api/v1/events`) and the change feed
  (`/api/v1/mail/changes`).
- **mailto: links** open the New message dialog. On Windows the setup only offers the app for them
  (Settings → Default apps); it doesn't replace the mail app someone already uses.
- **Links** in emails and in the panel open in the person's browser.
- **Downloads** are saved in the Downloads folder and shown in Finder or File Explorer. On Windows
  they are marked as coming from the internet, as browsers do.
- **Updates** install themselves from GitHub Releases (the `desktop-latest` feed). On Windows the
  installer has to close the app, so a downloaded update waits until the person quits or chooses
  **Restart to update** in the icon's menu.

## iPhone

The iPhone app is the same code and the same panel (which has a phone layout). What a phone can't do
is left out with `#[cfg(desktop)]`: the tray icon, the updater, starting only once. What differs:

- iOS pauses apps in the background, so there are **no new-mail notifications** yet. They would need
  Apple's push service, and with it a relay: a self-hosted server can't hold the app's push key.
- Attachments go to the share sheet (Save to Files, open in another app) instead of Downloads.
- `mailto:` links stay with Apple's Mail; another default mail app needs a permission from Apple.

The Xcode project is in `src-tauri/gen/apple`; `project.yml` is its source (`xcodegen`), and
`tauri.ios.conf.json` has the app's id, `com.cloudmailmcp.app`. Building needs Xcode (opened once, so
it can finish its own setup), `rustup target add aarch64-apple-ios aarch64-apple-ios-sim` (Intel Macs:
`x86_64-apple-ios` for the simulator) and `brew install xcodegen cocoapods libimobiledevice`:

```sh
cd apps/desktop
pnpm tauri ios dev                # in the simulator, with the panel's dev server
pnpm tauri ios build --open       # opens Xcode: pick your team under Signing, then run it on a phone
```

The Desktop workflow (`only: iphone`) signs in and reads mail in the simulator
(`test/iphone.mjs`, with screenshots) and builds an unsigned package.

## Build and run

Needs Rust (`rustup`, with the `aarch64-apple-darwin` and `x86_64-apple-darwin` targets), Node 22
and pnpm.

```sh
pnpm --filter @cloud-mail-mcp/desktop app:dev     # window with the panel's dev server (hot reload)
pnpm --filter @cloud-mail-mcp/desktop app:build   # universal .app and .dmg (needs the updater key)
pnpm --filter @cloud-mail-mcp/desktop app:build:windows   # on Windows: the setup .exe
```

Building for Windows needs Windows (the Desktop workflow does it). From a Mac, `cargo xwin clippy
--target x86_64-pc-windows-msvc --all-targets` in `src-tauri` checks the Windows code
(`cargo install cargo-xwin`, `brew install llvm`). What differs on Windows is in
`tauri.windows.conf.json`, `windows/installer.nsh` (the setup's extra steps) and the
`#[cfg(windows)]` parts of `src/`.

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

`CMCP_DEV_EVAL='<javascript>'` runs a script in the window five seconds after the start. Release
builds contain neither.

## Tests

```sh
cd src-tauri
cargo test                       # address checks; the sign-in test is skipped
CMCP_TEST_SERVER=http://127.0.0.1:8787 CMCP_TEST_COOKIE='cloud_mail_mcp_session=…' cargo test
```

With a running server and a session cookie on it, `tests/sign_in.rs` goes through the real
sign-in: registration, consent, code exchange, the Keychain, refresh, an `/api/v1` call and
sign-out. Use a test server: the test signs in and out as that person.
`apps/server/test/desktop-server.ts` is one, and prints both values.

`test/windows.mjs` tries the installed Windows app on a real Windows desktop: setup, sign-in
through the browser, an update from an older version, notifications, links, closing, quitting and
uninstalling. The Desktop workflow runs it and attaches its screenshots.

Starting the app with `--quit` quits the one that is running.

## Releases

`.github/workflows/desktop.yml` builds both apps. Push a tag `desktop-vX.Y.Z` that matches the
version in `src-tauri/tauri.conf.json` to publish "Cloud Mail MCP desktop app X.Y.Z" and point the
update feed at it. Desktop releases are never marked "latest", because the server's installer
and its update checks use the repository's latest release. See the workflow file for the
secrets it needs.

The installers are also kept under fixed names in the `desktop-latest` release
(`Cloud-Mail-MCP-mac.dmg`, `Cloud-Mail-MCP-windows-setup.exe`), so download links on the website and
in the main README always give the newest version.
