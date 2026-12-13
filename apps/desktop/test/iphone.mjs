/**
 * The iPhone app in Apple's simulator (the Desktop workflow runs it, on a Mac):
 *
 *   node test/iphone.mjs <Cloud Mail MCP.app, a debug build for the simulator> <folder for screenshots>
 *
 * Starts it, signs in, reads the mail and takes pictures along the way. Needs
 * apps/server/test/desktop-server.ts running; its first output line is in TEST_SERVER.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [app, out] = process.argv.slice(2).map((p) => resolve(p));
const { server, control, cookie } = JSON.parse(process.env.TEST_SERVER);
const ID = "com.cloudmailmcp.app";
mkdirSync(out, { recursive: true });

const simctl = (args, env = {}) =>
  execFileSync("xcrun", ["simctl", ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });

// The newest system on this Mac, and a current iPhone.
const { devices } = JSON.parse(simctl(["list", "devices", "available", "-j"]));
const [system, phones] = Object.entries(devices)
  .filter(([name, list]) => /iOS/.test(name) && list.some((d) => /^iPhone/.test(d.name)))
  .sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))
  .at(-1);
const phone = phones.find((d) => /^iPhone \d+$/.test(d.name)) ?? phones[0];
console.log(`# ${phone.name}, ${system.split(".").at(-1)}`);
if (phone.state !== "Booted") simctl(["boot", phone.udid]);
simctl(["bootstatus", phone.udid, "-b"]);
const U = phone.udid;

const shot = (name) => simctl(["io", U, "screenshot", join(out, `${name}.png`)]);
/** Start the app; `js` runs in its window 5 seconds later (debug builds only). */
const start = (js = "") =>
  simctl(["launch", "--terminate-running-process", U, ID], { SIMCTL_CHILD_CMCP_DEV_EVAL: js });
/** What the app printed (it goes to the system's log). */
const appLog = () =>
  simctl([
    ...["spawn", U, "log", "show", "--last", "5m", "--info", "--debug", "--style", "compact"],
    ...["--predicate", 'processImagePath ENDSWITH "/Cloud Mail MCP"'],
  ]);
/** Really tap a link in the app (iphone-tap/Tap.swift). */
function tap(label) {
  const dir = mkdtempSync(join(tmpdir(), "tap-"));
  cpSync(join(import.meta.dirname, "iphone-tap"), dir, { recursive: true });
  execFileSync("xcodegen", ["generate", "--quiet"], { cwd: dir });
  execFileSync(
    "xcodebuild",
    [
      ...["test", "-quiet", "-project", join(dir, "Tap.xcodeproj"), "-scheme", "Tap"],
      ...["-destination", `id=${U}`, "-derivedDataPath", join(dir, "build")],
    ],
    { stdio: ["ignore", 2, 2], env: { ...process.env, TEST_RUNNER_LABEL: label } },
  );
}
async function until(what, fn, seconds = 120) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (await fn()) return;
    if (await seen("/clicked/error")) throw new Error(`A script in the window failed: ${what}`);
    await sleep(500);
  }
  shot("failure");
  throw new Error(`Timed out: ${what}`);
}
const seen = async (path) => {
  const get = async () => (await fetch(`${control}/seen`)).json();
  return (await get().catch(get)).includes(path); // once more if the connection broke
};
/** Report from inside the window: opens nothing, just asks the test server for `path`. */
const report = (path) => `new Image().src = ${JSON.stringify(`${control}${path}`)};`;
/** Wait in the window until `find` (an expression) gives something, then use it as `it`. */
const when = (what, find, then = "") => `await (async () => {
  for (let i = 0; i < 180; i++) {
    const it = ${find};
    if (it) { ${then}; return; }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(${JSON.stringify(`never appeared: ${what}`)});
})();`;
/** Click the last visible button or link with this text (or label), once it's there. */
const click = (text) =>
  when(
    text,
    `[...document.querySelectorAll("button, a")].filter((e) => e.getClientRects().length &&
       [e.textContent.trim(), e.getAttribute("aria-label")].includes(${JSON.stringify(text)})).at(-1)`,
    "it.click()",
  );
const wait = (ms) => `await new Promise((r) => setTimeout(r, ${ms}));`;
const script = (...lines) =>
  `(async () => { ${lines.join("\n")} })().catch((e) => { ${report("/clicked/error")} console.error(e); })`;

let step = 0;
const ok = (what) => console.log(`ok ${++step} - ${what}`);
try {
  simctl(["install", U, app]);
  // iOS asks "Open in Cloud Mail MCP?" before a link goes to the app, and simctl can't tap: answer
  // it ahead, for links opened by simctl on this simulator.
  simctl([
    ...["spawn", U, "defaults", "write", "com.apple.launchservices.schemeapproval"],
    ...["com.apple.CoreSimulator.CoreSimulatorBridge-->com.cloudmailmcp.desktop", ID],
  ]);
  start();
  await sleep(12_000);
  shot("1-first-start");
  ok("starts");

  start(
    script(
      when("the server field", `document.getElementById("server")`),
      `const i = document.getElementById("server");
       Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(i, ${JSON.stringify(server)});
       i.dispatchEvent(new Event("input", { bubbles: true }));
       i.form.requestSubmit();`,
    ),
  );
  let request;
  await until("Safari to open the sign-in page", async () => {
    ({ request } = await (await fetch(`${control}/consent`)).json());
    return request;
  });
  await sleep(2000);
  shot("2-in-the-browser");
  // Choose "Sign in", as the person would there, and open the link it leads to.
  const answer = await fetch(`${server}/api/v1/oauth/requests/${request}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ decision: "sign_in" }),
  });
  const { redirect } = await answer.json();
  assert.match(redirect, /^com\.cloudmailmcp\.desktop:\/callback\?/);
  assert.ok(!(await seen("/signed-in")), "not signed in before the link comes back");
  try {
    simctl(["openurl", U, redirect]);
  } catch {
    // On a slow Mac simctl gives up waiting although the link arrives; the next line tells.
    console.log("# simctl openurl gave up waiting");
  }
  await until("the app to use its sign-in", () => seen("/signed-in"));
  await sleep(4000);
  shot("3-signed-in");
  ok("signs in through the browser and back");

  // A new start: it remembers the sign-in.
  start(
    script(
      click("Mail"),
      when("the mail", `document.body?.innerText.includes("Lunch Thursday?")`),
      report("/clicked/mail"),
    ),
  );
  await until("the mail, still signed in", () => seen("/clicked/mail"));
  shot("4-mail");
  ok("stays signed in and shows the mail");

  start(
    script(
      click("Mail"),
      wait(1500),
      click("Folders"),
      when("the folders", `document.body.innerText.includes("New folder")`),
      report("/clicked/folders"),
    ),
  );
  await until("the folders", () => seen("/clicked/folders"));
  await sleep(4000);
  shot("5-folders");
  start(script(click("Mail"), wait(1500), click("New"), wait(800), report("/clicked/new")));
  await until("a new message", () => seen("/clicked/new"));
  await sleep(1500);
  shot("6-new-message");
  start(
    script(
      click("More"),
      wait(500),
      click("Settings"),
      when(
        "the server's address",
        `document.getElementById("purl")?.placeholder === ${JSON.stringify(server)}`,
      ),
      wait(1000),
      report("/clicked/settings"),
    ),
  );
  await until("the settings", () => seen("/clicked/settings"));
  shot("7-settings");
  ok("folders, new message and settings open");

  // The same kind of frame the reader uses: no scripts inside. The link must leave the app.
  const label = "Link in an email";
  start(
    script(
      when("the mail", `document.body?.innerText.includes("Lunch Thursday?")`),
      `const f = document.createElement("iframe");
       f.sandbox = "allow-same-origin allow-popups allow-popups-to-escape-sandbox";
       f.style = "position:fixed;z-index:99;top:200px;left:0;width:100%;height:200px;background:white";
       f.srcdoc = '<base target="_blank"><a style="font-size:32px" href="${control}/clicked/email">${label}</a>';
       document.body.append(f);`,
    ),
  );
  tap(label);
  await until("the link in Safari", () => seen("/clicked/email"));
  await sleep(3000);
  shot("8-link-in-browser");
  ok("links in an email open in the browser");

  assert.ok(!(await seen("/clicked/error")), "no script errors");
  console.log(`1..${step}`);
} catch (e) {
  console.error(`not ok ${step + 1}\n`, e);
  try {
    shot("failure");
    writeFileSync(join(out, "app.log"), appLog());
  } catch {}
  process.exit(1);
}
