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
import { mkdirSync, readFileSync } from "node:fs";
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
const log = join(out, "app.log");
/** Start the app; `js` runs in its window 5 seconds later (debug builds only). */
const start = (js = "", env = {}) =>
  simctl(["launch", "--terminate-running-process", `--stdout=${log}`, `--stderr=${log}`, U, ID], {
    SIMCTL_CHILD_CMCP_DEV_EVAL: js,
    ...env,
  });
async function until(what, fn, seconds = 60) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(500);
  }
  shot("failure");
  throw new Error(`Timed out: ${what}`);
}
const seen = async (path) => (await (await fetch(`${control}/seen`)).json()).includes(path);
/** Report from inside the window: opens nothing, just asks the test server for `path`. */
const report = (path) => `new Image().src = ${JSON.stringify(`${control}${path}`)};`;
/** Click the last visible button or link with this text (or label). */
const click = (text) => `{
  const all = [...document.querySelectorAll("button, a")].filter((e) => e.getClientRects().length);
  all.filter((e) => [e.textContent.trim(), e.getAttribute("aria-label")].includes(${JSON.stringify(text)})).at(-1).click();
}`;
const wait = (ms) => `await new Promise((r) => setTimeout(r, ${ms}));`;
const script = (...lines) =>
  `(async () => { ${lines.join("\n")} })().catch((e) => { ${report("/clicked/error")} console.error(e); })`;

let step = 0;
const ok = (what) => console.log(`ok ${++step} - ${what}`);
try {
  simctl(["install", U, app]);
  start();
  await sleep(12_000);
  shot("1-first-start");
  ok("starts");

  start("", { SIMCTL_CHILD_CMCP_DEV_SIGN_IN: `${server} ${cookie}` });
  await until("the app to read the mail folders", () =>
    /unread: \d/.test(readFileSync(log, "utf8")),
  );
  await sleep(5000);
  ok("signs in");

  // A new start, without the sign-in helper: it remembers.
  start(
    script(
      click("Mail"),
      wait(2000),
      `if (document.body.innerText.includes("Lunch Thursday?")) ${report("/clicked/mail")}`,
    ),
  );
  await until("the mail, still signed in", () => seen("/clicked/mail"));
  shot("2-mail");
  ok("stays signed in and shows the mail");

  start(script(click("Mail"), wait(1500), click("Folders"), wait(800), report("/clicked/folders")));
  await until("the folders", () => seen("/clicked/folders"));
  await sleep(500);
  shot("3-folders");
  start(script(click("Mail"), wait(1500), click("New"), wait(800), report("/clicked/new")));
  await until("a new message", () => seen("/clicked/new"));
  await sleep(1500);
  shot("4-new-message");
  start(
    script(click("More"), wait(500), click("Settings"), wait(1500), report("/clicked/settings")),
  );
  await until("the settings", () => seen("/clicked/settings"));
  shot("5-settings");
  ok("folders, new message and settings open");

  // The same kind of frame the reader uses: no scripts inside. The link must leave the app.
  start(
    script(
      `const f = document.createElement("iframe");
       f.sandbox = "allow-same-origin allow-popups allow-popups-to-escape-sandbox";
       f.srcdoc = '<base target="_blank"><a href="${control}/clicked/email">link</a>';
       await new Promise((r) => { f.onload = r; document.body.append(f); });
       f.contentDocument.querySelector("a").click();`,
    ),
  );
  await until("the link in Safari", () => seen("/clicked/email"));
  await sleep(3000);
  shot("6-link-in-browser");
  ok("links in an email open in the browser");

  // The way the browser hands a sign-in back.
  start();
  await sleep(4000);
  simctl(["openurl", U, "com.cloudmailmcp.desktop:/callback?state=test"]);
  await until("the app's own link", () =>
    readFileSync(log, "utf8").includes("link: com.cloudmailmcp.desktop:"),
  );
  ok("the browser can hand a sign-in back");
  assert.ok(!(await seen("/clicked/error")), "no script errors");
  console.log(`1..${step}`);
} catch (e) {
  console.error(`not ok ${step + 1}\n`, e);
  try {
    shot("failure");
    console.error(readFileSync(log, "utf8").slice(-4000));
  } catch {}
  process.exit(1);
}
