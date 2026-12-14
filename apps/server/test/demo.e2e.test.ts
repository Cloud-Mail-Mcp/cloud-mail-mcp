/**
 * Demo mode: made-up mailboxes, a login that can use mail and change nothing else, mail that comes
 * back, and a refusal to run on a server with real mail. Has its own database, because demo mode
 * wants a server to itself. Needs Postgres only (docker compose up -d).
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { runtime } from "@cloud-mail-mcp/core";
import { createDb, runMigrations, sql } from "@cloud-mail-mcp/db";
import { type AppDeps, buildApp } from "../src/app";
import { config } from "../src/config";
import { DEMO_EMAIL, setUpDemo } from "../src/demo";
import { fillDemoMailboxes } from "../src/demo/mailbox";

const up = await new Promise<boolean>((res) => {
  const s = connect(5433, "127.0.0.1", () => {
    s.destroy();
    res(true);
  }).on("error", () => res(false));
});
const skip = !up && "Postgres not running";
const NAME = "cmcp_test_demo";
const dataDir = mkdtempSync(join(tmpdir(), "cmcp-demo-"));

let base = "";
let cookie = "";
let deps: AppDeps;
let closeAll = async () => {};

async function api(method: string, path: string, body?: unknown) {
  const r = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json()) as any };
}
const syncAll = async () => {
  for (const a of (await api("GET", "/accounts")).body.accounts)
    await deps.sync.syncAccount(a.id, { bodyBudgetMs: 10_000 });
};
const subjects = async (q: string) =>
  ((await api("GET", `/mail/search?q=${encodeURIComponent(q)}`)).body.messages as any[]).map(
    (m) => m.subject as string,
  );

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
  const built = await buildApp({
    db: pg.db,
    config: { ...config, databaseUrl: url.href, dataDir, demo: true },
    masterKey: Buffer.alloc(32, 5),
    masterKeyInfo: { source: "env" },
    logger: false,
  });
  deps = built.deps;
  await setUpDemo(deps);
  base = await built.app.listen({ host: "127.0.0.1", port: 0 });
  closeAll = async () => {
    await built.app.close();
    await pg.close();
  };
});
after(() => closeAll());

test("the demo login works and is kept in the data folder", { skip }, async () => {
  const password = /Password: (\S+)/.exec(
    readFileSync(join(dataDir, "demo-login.txt"), "utf8"),
  )?.[1];
  const r = await fetch(`${base}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: DEMO_EMAIL, password }),
  });
  assert.equal(r.status, 200);
  cookie = (r.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  assert.equal((await api("GET", "/auth/me")).body.user.role, "member");
  assert.equal((await api("GET", "/setup/status")).body.needsSetup, false);
  await syncAll();
  assert.ok((await subjects("in:inbox")).includes("Q3 launch plan"));
});

test("it can't change the server or connect a mailbox", { skip }, async () => {
  const mailbox = { moduleId: "imap", address: "someone@example.com", config: {} };
  for (const [method, path, body] of [
    ["POST", "/accounts", mailbox],
    ["POST", "/accounts/test", mailbox],
    ["POST", "/agents", { name: "x" }],
    ["PUT", "/settings/general", { publicUrl: "https://example.com" }],
  ] as const)
    assert.equal((await api(method, path, body)).status, 403, `${method} ${path}`);
  // Not even the owner could: the mail module isn't there.
  assert.deepEqual(
    (await api("GET", "/modules")).body.modules.map((m: { id: string }) => m.id),
    ["demo"],
  );
});

test("mail moves between the demo mailboxes, and a draft can be sent", { skip }, async () => {
  const { accounts } = (await api("GET", "/accounts")).body;
  const dana = accounts.find((a: { address: string }) => a.address === "dana@example.com");
  const sent = await api("POST", "/mail/send", {
    accountId: dana.id,
    to: ["billing@example.org", "nobody@example.com"],
    subject: "Hello from the test",
    text: "Hi",
  });
  assert.equal(sent.body.status, "sent");
  await syncAll();
  assert.deepEqual(await subjects('subject:"Hello from the test" in:inbox'), [
    "Hello from the test",
  ]);

  const [draft] = (await api("GET", "/mail/search?q=in:drafts")).body.messages;
  const done = await api("POST", `/mail/drafts/${draft.id}/send`, {
    to: ["jordan@example.com"],
    subject: draft.subject,
    text: "Finished",
  });
  assert.equal(done.status, 200);
  await syncAll();
  assert.deepEqual(await subjects("in:drafts"), []);
});

test("the original mail comes back", { skip }, async () => {
  await fillDemoMailboxes();
  await syncAll();
  assert.deepEqual(await subjects('subject:"Hello from the test"'), []);
  assert.deepEqual(await subjects("in:drafts"), ["Notes for the Thursday review"]);
});

test("refuses a server that has a real mailbox", { skip }, async () => {
  await deps.db.execute(sql`
    insert into accounts (org_id, module_id, address, credentials_enc, data_key_enc)
    select id, 'imap', 'real@example.com', '\\x00', '\\x00' from orgs limit 1`);
  await assert.rejects(setUpDemo(deps), /real mailbox/);
});
