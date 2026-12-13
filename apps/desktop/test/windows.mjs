/**
 * The installed Windows app, end to end, on a real Windows desktop (the Desktop workflow runs it):
 *
 *   node test/windows.mjs <old-setup.exe> <version it updates to> <folder for screenshots>
 *
 * Installs an older build that looks for updates at the test server, signs in through the
 * browser hand-off, updates it, and checks the updated app: still signed in, notifications, the
 * unread count, mailto: links, links in emails, closing to the notification area, quitting and
 * uninstalling. Needs apps/server/test/desktop-server.ts running; its first output line is in
 * TEST_SERVER.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [oldSetup, version, out] = process.argv.slice(2);
const { server, control, cookie } = JSON.parse(process.env.TEST_SERVER);
const CDP = "http://127.0.0.1:9222";
const DIR = join(process.env.LOCALAPPDATA, "Cloud Mail MCP");
const EXE = join(DIR, "cloud-mail-mcp-desktop.exe");
const UNINSTALL = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Cloud Mail MCP";
mkdirSync(out, { recursive: true });
// Opens the web view's debugging port. The build machine runs as administrator, where web views
// ignore the WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS variable and HKCU; only HKLM counts.
execFileSync("reg", [
  "add",
  "HKLM\\Software\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments",
  ...[
    "/v",
    "cloud-mail-mcp-desktop.exe",
    "/t",
    "REG_SZ",
    "/d",
    "--remote-debugging-port=9222",
    "/f",
  ],
]);

// ─────────── helpers ───────────

async function until(what, fn, seconds = 30) {
  const end = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await sleep(300);
  }
  throw new Error(`Timed out: ${what}${last ? ` (${last.message})` : ""}`);
}
const json = async (url, init) => (await fetch(url, init)).json();
/** Windows PowerShell (5.1: it can use the notification APIs). */
const ps = (script, env = {}) =>
  execFileSync("powershell.exe", ["-NoProfile", "-Command", script], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  }).trim();
/** A registry value ("" for the key's default), or null. */
function reg(key, name = "") {
  const r = spawnSync("reg", ["query", key, ...(name ? ["/v", name] : ["/ve"])], {
    encoding: "utf8",
  });
  return r.status ? null : (/REG_\w+\s+(.*)/.exec(r.stdout)?.[1]?.trim() ?? null);
}
const running = () =>
  Number(ps("@(Get-Process cloud-mail-mcp-desktop -ErrorAction SilentlyContinue).Count"));
/** By title: the process also has helper windows that count as visible but show nothing. */
const windowShown = () =>
  ps(`
    Add-Type -Namespace Win -Name Api -MemberDefinition '
      [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string c, string t);
      [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);'
    [Win.Api]::IsWindowVisible([Win.Api]::FindWindow([NullString]::Value, "Cloud Mail MCP"))`) ===
  "True";
/** The whole desktop, as the person sees it. */
const desktopShot = (name) =>
  ps(
    `Add-Type -AssemblyName System.Windows.Forms,System.Drawing
     $b=[System.Windows.Forms.SystemInformation]::VirtualScreen
     $i=New-Object System.Drawing.Bitmap $b.Width,$b.Height
     [System.Drawing.Graphics]::FromImage($i).CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size)
     $i.Save($env:SHOT)`,
    { SHOT: join(out, `${name}.png`) },
  );
const startApp = (...args) => spawn(EXE, args, { detached: true, stdio: "ignore" }).unref();
/** Open a link the way a browser does: hand it to Windows. */
const openLink = (link) => ps("Start-Process $env:LINK", { LINK: link });

/** The app's page, through the web view's debugging port. */
async function page() {
  const target = await until(
    "the app's page",
    async () =>
      (await json(`${CDP}/json`)).find(
        (t) => t.type === "page" && t.url.includes("tauri.localhost"),
      ),
    60,
  );
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, no) => {
    ws.onopen = ok;
    ws.onerror = () => no(new Error("no debugging connection"));
  });
  let id = 0;
  const waiting = new Map();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    waiting.get(d.id)?.(d);
    waiting.delete(d.id);
  };
  const send = (method, params = {}) =>
    new Promise((ok, no) => {
      const n = ++id;
      waiting.set(n, (d) => (d.error ? no(new Error(d.error.message)) : ok(d.result)));
      ws.send(JSON.stringify({ id: n, method, params }));
    });
  const p = {
    send,
    async run(expression) {
      const r = await send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description);
      return r.result.value;
    },
    has: (text) => p.run(`document.body.innerText.includes(${JSON.stringify(text)})`),
    waitFor: (text, s) => until(`"${text}" in the window`, () => p.has(text), s),
    async click(x, y) {
      for (const type of ["mousePressed", "mouseReleased"])
        await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    },
    async shot(name) {
      const r = await send("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(out, `${name}.png`), Buffer.from(r.data, "base64"));
    },
    close: () => ws.close(),
  };
  return p;
}

let step = 0;
async function check(name, fn) {
  await fn();
  console.log(`ok ${++step} - ${name}`);
}

// ─────────── the checks ───────────

try {
  const mailtoBefore = reg("HKCU\\Software\\Classes\\mailto");

  await check("installs for this person, without taking over mailto: links", async () => {
    execFileSync(oldSetup, ["/S"]);
    await until("the app to be installed", () => existsSync(EXE) && reg(UNINSTALL, "DisplayName"));
    assert.equal(reg(UNINSTALL, "DisplayVersion"), "0.0.1");
    const opens = `"${EXE}" "%1"`;
    assert.equal(
      reg("HKCU\\Software\\Classes\\com.cloudmailmcp.desktop\\shell\\open\\command"),
      opens,
    );
    assert.equal(reg("HKCU\\Software\\Classes\\CloudMailMCP.mailto\\shell\\open\\command"), opens);
    assert.equal(
      reg("HKCU\\Software\\RegisteredApplications", "Cloud Mail MCP"),
      "Software\\CloudMailMCP\\Capabilities",
    );
    assert.equal(
      reg("HKCU\\Software\\CloudMailMCP\\Capabilities\\URLAssociations", "mailto"),
      "CloudMailMCP.mailto",
    );
    assert.equal(reg("HKCU\\Software\\Classes\\mailto"), mailtoBefore, "mailto: is left alone");
  });

  await check("signs in through the browser and back", async () => {
    startApp();
    const p = await page();
    await p.waitFor("Connect to your server", 60);
    desktopShot("1-first-start");
    await p.run(`(() => {
      const i = document.getElementById("server");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(i, ${JSON.stringify(server)});
      i.dispatchEvent(new Event("input", { bubbles: true }));
      i.form.requestSubmit();
    })()`);
    await p.waitFor("Finish signing in in your browser");
    const request = await until(
      "the browser to open the sign-in page",
      async () => (await json(`${control}/consent`)).request,
      90,
    );
    const { redirect } = await json(`${server}/api/v1/oauth/requests/${request}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ decision: "sign_in" }),
    });
    assert.match(redirect, /^com\.cloudmailmcp\.desktop:\/callback\?/);
    openLink(redirect);
    await until("the window to be signed in", () => p.has("Spam & sorting"), 60);
    assert.equal(running(), 1, "the link went to the running app");
    assert.match(
      execFileSync("cmdkey", ["/list"], { encoding: "utf8" }),
      /com\.cloudmailmcp\.desktop/,
      "the sign-in is in Credential Manager",
    );
    p.close();
  });

  await check("installs an update when it quits, not before", async () => {
    await until(
      "the update notice",
      () => existsSync(EXE) && toasts().includes(`Version ${version} installs when you quit`),
      120,
    );
    assert.equal(reg(UNINSTALL, "DisplayVersion"), "0.0.1");
    assert.equal(running(), 1);
    startApp("--quit");
    await until("the new version", () => reg(UNINSTALL, "DisplayVersion") === version, 120);
    await sleep(5000); // the installer finishing
    assert.equal(running(), 0, "quitting means quitting");
  });

  startApp();
  const p = await page();

  await check("the updated app is still signed in and shows the mail", async () => {
    await p.waitFor("Spam & sorting", 60);
    await p.run(
      `[...document.querySelectorAll("a")].find((a) => a.textContent.includes("Mail") && a.getAttribute("href")?.endsWith("/mail")).click()`,
    );
    await p.waitFor("Lunch Thursday?");
    await sleep(1000);
    await p.shot("2-mail");
    desktopShot("3-desktop");
  });

  await check("notifies about new mail", async () => {
    await sleep(3000); // connected to the live stream
    await fetch(`${control}/add?from=Jordan%20Diaz&subject=Site%20photos`);
    await until("the notification", () => /Jordan Diaz[\s\S]*Site photos/.test(toasts()), 90);
    desktopShot("4-notification");
  });

  await check("a mailto: link starts a message in the running app", async () => {
    startApp("mailto:sam@example.net?subject=Hello%20there");
    await until("the new message", () =>
      p.run(
        `[...document.querySelectorAll("[role=dialog] input")].some((i) => i.value === "Hello there")`,
      ),
    );
    await p.shot("5-compose");
    assert.equal(running(), 1);
    await p.run(`location.reload()`);
    await p.waitFor("Lunch Thursday?");
  });

  await check("links in an email open in the browser, not in the app", async () => {
    // The same frame the reader uses: no scripts inside.
    await p.run(`new Promise((ok) => {
      const f = document.createElement("iframe");
      f.id = "test-mail";
      f.sandbox = "allow-same-origin allow-popups allow-popups-to-escape-sandbox";
      f.srcdoc = '<base target="_blank"><a href="${control}/clicked/email" style="position:fixed;inset:0;background:#eee">link</a>';
      f.style = "position:fixed;left:0;top:0;width:200px;height:200px;z-index:9999";
      f.onload = () => ok(true);
      document.body.append(f);
    })`);
    await p.click(100, 100);
    await until(
      "the browser",
      async () => (await json(`${control}/seen`)).includes("/clicked/email"),
      60,
    );
    const pages = (await json(`${CDP}/json`)).filter((t) => t.type === "page");
    assert.equal(pages.length, 1, "no extra app window");
    await p.run(`document.getElementById("test-mail").remove()`);
  });

  await check(
    "closing the window keeps it running; starting it again shows the window",
    async () => {
      p.close();
      ps(
        "(Get-Process cloud-mail-mcp-desktop | Where-Object { $_.MainWindowHandle -ne 0 }).CloseMainWindow()",
      );
      await until("the window to close", () => !windowShown());
      assert.equal(running(), 1);
      await until("the one-time explanation", () => toasts().includes("still running"));
      startApp();
      await until("the window to come back", windowShown);
      assert.equal(running(), 1);
    },
  );

  await check("quits and uninstalls cleanly", async () => {
    startApp("--quit");
    await until("the app to quit", () => running() === 0);
    spawnSync(join(DIR, "uninstall.exe"), ["/S"]);
    await until("the app to be gone", () => !existsSync(EXE) && !reg(UNINSTALL, "DisplayName"), 60);
    await until(
      "its registrations to be gone",
      () =>
        !reg("HKCU\\Software\\RegisteredApplications", "Cloud Mail MCP") &&
        !reg("HKCU\\Software\\Classes\\CloudMailMCP.mailto") &&
        !reg("HKCU\\Software\\Classes\\com.cloudmailmcp.desktop"),
    );
  });
  console.log(`1..${step}`);
} catch (e) {
  console.error(`not ok ${step + 1}\n`, e);
  try {
    desktopShot("failure");
    console.error("Notifications:\n", toasts());
  } catch {}
  process.exit(1);
}

/** The texts of the app's notifications in the Action Center. */
function toasts() {
  return ps(`
    [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
    [Windows.UI.Notifications.ToastNotificationManager]::History.GetHistory("com.cloudmailmcp.desktop") | ForEach-Object { $_.Content.GetXml() }`);
}
