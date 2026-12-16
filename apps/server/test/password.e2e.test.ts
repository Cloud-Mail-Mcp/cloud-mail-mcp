/**
 * Passwords: a forgotten one reset through reset-password.txt in the data folder, and changing
 * your own while signed in. Own database. Needs Postgres only (docker compose up -d).
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { runtime } from "@cloud-mail-mcp/core";
import { createDb, type Db, runMigrations, sessions, sql } from "@cloud-mail-mcp/db";
import { buildApp } from "../src/app";
import { config } from "../src/config";
import { RESET_FILE, resetPasswordFromFile } from "../src/reset-password";

const up = await new Promise<boolean>((res) => {
  const s = connect(5433, "127.0.0.1", () => {
    s.destroy();
    res(true);
  }).on("error", () => res(false));
});
const skip = !up && "Postgres not running";
const NAME = "cmcp_test_password";
const EMAIL = "pat@example.com";
const FIRST = "first-password-123";
const dataDir = mkdtempSync(join(tmpdir(), "cmcp-password-"));
const file = join(dataDir, RESET_FILE);

let base = "";
let db: Db;
let closeAll = async () => {};

async function login(email: string, password: string) {
  const r = await fetch(`${base}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  return { status: r.status, cookie: (r.headers.get("set-cookie") ?? "").split(";")[0] ?? "" };
}
async function call(cookie: string, method: string, path: string, body?: unknown) {
  const r = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json()) as any };
}
const sessionCount = async () => (await db.select().from(sessions)).length;

before(async () => {
  if (!up) return;
  const admin = createDb(config.databaseUrl);
  await admin.db.execute(sql.raw(`drop database if exists ${NAME} with (force)`));
  await admin.db.execute(sql.raw(`create database ${NAME}`));
  await admin.close();
  const url = new URL(config.databaseUrl);
  url.pathname = `/${NAME}`;
  await runMigrations(url.href, runtime.migrationsDir);
  const pg = createDb(url.href);
  db = pg.db;
  const built = await buildApp({
    db,
    config: { ...config, databaseUrl: url.href, dataDir },
    masterKey: Buffer.alloc(32, 6),
    masterKeyInfo: { source: "env" },
    logger: false,
  });
  base = await built.app.listen({ host: "127.0.0.1", port: 0 });
  const setup = await fetch(`${base}/api/v1/setup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: FIRST }),
  });
  assert.equal(setup.status, 200);
  closeAll = async () => {
    await built.app.close();
    await pg.close();
  };
});
after(() => closeAll());

test("no file, no change", { skip }, async () => {
  await resetPasswordFromFile(db, dataDir);
  assert.equal(existsSync(file), false);
  assert.equal((await login(EMAIL, FIRST)).status, 200);
});

test("an email nobody uses changes nothing", { skip }, async () => {
  writeFileSync(file, "someone@example.com\n");
  await resetPasswordFromFile(db, dataDir);
  assert.match(
    readFileSync(file, "utf8"),
    /Nobody on this server signs in as someone@example\.com/,
  );
  assert.doesNotMatch(readFileSync(file, "utf8"), /^Password:/m);
  assert.equal((await login(EMAIL, FIRST)).status, 200);
});

test("the file gives a new password and signs out everywhere", { skip }, async () => {
  assert.ok((await sessionCount()) > 0);
  writeFileSync(file, `  ${EMAIL.toUpperCase()}  \n`);
  await resetPasswordFromFile(db, dataDir);
  const text = readFileSync(file, "utf8");
  const password = /^Password: (\S+)$/m.exec(text)?.[1];
  assert.ok(password, text);
  assert.match(text, new RegExp(`^Email: ${EMAIL}$`, "m"));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(await sessionCount(), 0, "old sessions are gone");
  assert.equal((await login(EMAIL, FIRST)).status, 401, "the old password no longer works");
  assert.equal((await login(EMAIL, password)).status, 200);
  // A restart with the file still there doesn't reset it again.
  await resetPasswordFromFile(db, dataDir);
  assert.equal(readFileSync(file, "utf8"), text);
  assert.equal((await login(EMAIL, password)).status, 200);
});

test("changing your password needs the current one and keeps you signed in", { skip }, async () => {
  const password = /^Password: (\S+)$/m.exec(readFileSync(file, "utf8"))?.[1] ?? "";
  const here = (await login(EMAIL, password)).cookie;
  const elsewhere = (await login(EMAIL, password)).cookie;

  const wrong = await call(here, "POST", "/auth/password", {
    currentPassword: "not-it-at-all",
    newPassword: "a-brand-new-one",
  });
  assert.equal(wrong.status, 400);
  const short = await call(here, "POST", "/auth/password", {
    currentPassword: password,
    newPassword: "short",
  });
  assert.equal(short.status, 400);
  assert.ok(short.body.fields?.newPassword);

  const ok = await call(here, "POST", "/auth/password", {
    currentPassword: password,
    newPassword: "a-brand-new-one",
  });
  assert.equal(ok.status, 200);
  assert.equal((await call(here, "GET", "/auth/me")).status, 200, "this browser stays in");
  assert.equal((await call(elsewhere, "GET", "/auth/me")).status, 401, "others are signed out");
  assert.equal((await login(EMAIL, password)).status, 401);
  assert.equal((await login(EMAIL, "a-brand-new-one")).status, 200);
});
