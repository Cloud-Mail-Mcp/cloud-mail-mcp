/**
 * End-to-end: what the desktop app needs from the server. Signing in as yourself (OAuth scope
 * "account", loopback redirect, PKCE), bearer tokens on /api/v1, signed-in devices, the mail
 * change feed and the live event stream. Needs Postgres only (docker compose up -d).
 */
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { trimMailChanges } from "@cloud-mail-mcp/core";
import { createDb, eq, memberships, orgs, sql, users } from "@cloud-mail-mcp/db";
import { prepareTestDatabase } from "@cloud-mail-mcp/db/testing";
import { type AppDeps, buildApp } from "../src/app";
import { hashPassword } from "../src/auth";
import { config } from "../src/config";

const up = await new Promise<boolean>((res) => {
  const s = connect(5433, "127.0.0.1", () => {
    s.destroy();
    res(true);
  }).on("error", () => res(false));
});
const skip = !up && "Postgres not running";

const REDIRECT = "http://127.0.0.1:53682/callback";
let base = "";
let cookie = "";
let deps: AppDeps;
let pg: ReturnType<typeof createDb>;
let closeAll: () => Promise<void>;
let orgId = "";
let ownerEmail = "";
let accountId = "";
let folderId = 0;

async function api<T = any>(
  method: string,
  path: string,
  body?: unknown,
  auth: { cookie?: string; bearer?: string } = { cookie },
): Promise<T> {
  const r = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: {
      ...(auth.cookie ? { cookie: auth.cookie } : {}),
      ...(auth.bearer ? { authorization: `Bearer ${auth.bearer}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const j = await r.json();
  if (!r.ok)
    throw Object.assign(new Error(`${method} ${path} → ${r.status}`), { status: r.status, j });
  return j as T;
}
const status = async (path: string, bearer: string) =>
  (await fetch(`${base}/api/v1${path}`, { headers: { authorization: `Bearer ${bearer}` } })).status;

const form = async (path: string, fields: Record<string, string>) => {
  const r = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
  });
  return { status: r.status, body: (await r.json()) as Record<string, any> };
};

async function registerDesktop(redirect = "http://127.0.0.1/callback") {
  const r = await fetch(`${base}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Cloud Mail MCP for Mac",
      redirect_uris: [redirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  assert.equal(r.status, 201);
  return ((await r.json()) as { client_id: string }).client_id;
}

/** The desktop sign-in: browser to /oauth/authorize, the person clicks Sign in, app gets tokens. */
async function signIn(clientId: string, asCookie = cookie, redirectUri = REDIRECT) {
  const verifier = randomBytes(32).toString("base64url");
  const u = new URL(`${base}/oauth/authorize`);
  u.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri, // loopback: any port (RFC 8252)
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    scope: "account",
    state: "s1",
  }).toString();
  const r = await fetch(u, { redirect: "manual" });
  assert.equal(r.status, 302);
  const consent = new URL(r.headers.get("location") ?? "", base);
  assert.equal(consent.pathname, "/admin/connect");
  const id = consent.searchParams.get("request") ?? "";
  const info = await api("GET", `/oauth/requests/${id}`, undefined, { cookie: asCookie });
  assert.equal(info.request.kind, "account");
  assert.equal(info.request.clientName, "Cloud Mail MCP for Mac");
  assert.equal(
    info.request.redirectHost,
    redirectUri === REDIRECT ? "127.0.0.1:53682" : new URL(redirectUri).protocol.slice(0, -1),
  );
  const { redirect } = await api(
    "POST",
    `/oauth/requests/${id}`,
    { decision: "sign_in" },
    { cookie: asCookie },
  );
  const back = new URL(redirect);
  assert.equal(back.searchParams.get("state"), "s1");
  const t = await form("/oauth/token", {
    grant_type: "authorization_code",
    client_id: clientId,
    code: back.searchParams.get("code") ?? "",
    code_verifier: verifier,
    redirect_uri: redirectUri,
  });
  assert.equal(t.status, 200, JSON.stringify(t.body));
  return t.body as { access_token: string; refresh_token: string; scope: string };
}

async function addMessage(subject: string) {
  const [m] = (await deps.db.execute(sql`
    INSERT INTO messages (account_id, remote_id, date, subject)
    VALUES (${accountId}, ${`r-${randomUUID()}`}, now(), ${subject}) RETURNING id`)) as unknown as Array<{
    id: string;
  }>;
  const id = Number(m?.id);
  await deps.db.execute(sql`
    INSERT INTO message_folders (account_id, folder_id, message_id, date)
    VALUES (${accountId}, ${folderId}, ${id}, now())`);
  return id;
}

before(async () => {
  if (!up) return;
  const testUrl = await prepareTestDatabase(config.databaseUrl);
  pg = createDb(testUrl);
  const built = await buildApp({
    db: pg.db,
    config: { ...config, databaseUrl: testUrl, dataDir: join(tmpdir(), "cmcp-desktop-e2e") },
    masterKey: Buffer.alloc(32, 7),
    masterKeyInfo: { source: "env" },
    logger: false,
  });
  deps = built.deps;
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  base = `http://127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  closeAll = async () => {
    await built.app.close();
    await pg.close();
  };
  const [org] = await pg.db
    .insert(orgs)
    .values({ name: `desktop-e2e-${randomUUID()}` })
    .returning();
  orgId = org!.id;
  ownerEmail = `owner-${randomUUID().slice(0, 8)}@example.test`;
  const [u] = await pg.db
    .insert(users)
    .values({ email: ownerEmail, passwordHash: await hashPassword("e2e-password-123") })
    .returning();
  await pg.db.insert(memberships).values({ orgId, userId: u!.id, role: "owner" });
  const r = await fetch(`${base}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: ownerEmail, password: "e2e-password-123" }),
  });
  cookie = (r.headers.get("set-cookie") ?? "").split(";")[0] as string;

  // A mailbox with one folder, written straight to the database (no mail server needed).
  const [a] = (await pg.db.execute(sql`
    INSERT INTO accounts (org_id, module_id, address, credentials_enc, data_key_enc, status)
    VALUES (${orgId}, 'imap', ${`desk-${randomUUID().slice(0, 8)}@example.test`}, '\\x00', '\\x00', 'ok')
    RETURNING id`)) as unknown as Array<{ id: string }>;
  accountId = a!.id;
  const [f] = (await pg.db.execute(sql`
    INSERT INTO folders (account_id, path, remote_id, role) VALUES (${accountId}, 'INBOX', 'INBOX', 'inbox')
    RETURNING id`)) as unknown as Array<{ id: string }>;
  folderId = Number(f!.id);
});

after(async () => {
  if (!up) return;
  try {
    await deps.db.delete(orgs).where(eq(orgs.id, orgId));
    await deps.db.delete(users).where(eq(users.email, ownerEmail));
  } finally {
    await closeAll();
  }
});

test("sign in as yourself: the token works on /api/v1, not on /mcp; refresh rotates", {
  skip,
}, async () => {
  const meta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.ok(meta.scopes_supported.includes("account"));

  const clientId = await registerDesktop();
  const t = await signIn(clientId);
  assert.ok(t.access_token.startsWith("cmcp_ut_"));
  assert.equal(t.scope, "account");

  const me = await api("GET", "/auth/me", undefined, { bearer: t.access_token });
  assert.equal(me.user.email, ownerEmail);
  assert.ok(me.device, "names the device");
  const accts = await api("GET", "/accounts", undefined, { bearer: t.access_token });
  assert.ok(accts.accounts.some((x: { id: string }) => x.id === accountId));

  // Not an agent token: /mcp refuses it. And agents' tokens never work on /api/v1.
  const mcp = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${t.access_token}`, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(mcp.status, 401);
  assert.equal(await status("/auth/me", "cmcp_at_not-a-person-token"), 401);
  assert.equal(await status("/auth/me", `${t.access_token}x`), 401);

  // Refresh rotates; the old access token keeps working until it expires, the old refresh doesn't.
  const r1 = await form("/oauth/token", {
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: t.refresh_token,
  });
  assert.equal(r1.status, 200);
  assert.notEqual(r1.body.refresh_token, t.refresh_token);
  assert.equal(await status("/auth/me", r1.body.access_token), 200);

  // Reusing a rotated refresh token means it leaked: the whole device is signed out.
  const reuse = await form("/oauth/token", {
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: t.refresh_token,
  });
  assert.equal(reuse.status, 400);
  assert.equal(await status("/auth/me", r1.body.access_token), 401);
});

test("signed-in devices: listed, signed out from the panel or by the app itself", {
  skip,
}, async () => {
  const clientId = await registerDesktop();
  const a = await signIn(clientId);
  const b = await signIn(clientId);

  const list = await api("GET", "/auth/devices", undefined, { bearer: a.access_token });
  const mine = list.devices.filter((d: { name: string }) => d.name === "Cloud Mail MCP for Mac");
  assert.equal(mine.length, 2);
  assert.equal(mine.filter((d: { current: boolean }) => d.current).length, 1);

  const me = await api("GET", "/auth/me", undefined, { bearer: b.access_token });
  await api("DELETE", `/auth/devices/${me.device}`); // from the web panel
  assert.equal(await status("/auth/me", b.access_token), 401);
  const refresh = await form("/oauth/token", {
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: b.refresh_token,
  });
  assert.equal(refresh.status, 400);
  assert.equal(await status("/auth/me", a.access_token), 200, "the other device stays signed in");

  // The app signs itself out.
  await api("POST", "/auth/logout", undefined, { bearer: a.access_token });
  assert.equal(await status("/auth/me", a.access_token), 401);
  const left = await api("GET", "/auth/devices");
  assert.equal(
    left.devices.filter((d: { name: string }) => d.name === "Cloud Mail MCP for Mac").length,
    0,
  );
});

test("sign in through the app's own scheme (hosts whose firewall refuses localhost URLs)", {
  skip,
}, async () => {
  const appRedirect = "com.cloudmailmcp.desktop:/callback";
  const clientId = await registerDesktop(appRedirect);
  const t = await signIn(clientId, cookie, appRedirect);
  assert.equal(t.scope, "account");
  assert.equal(await status("/auth/me", t.access_token), 200);

  // Only reverse-domain schemes with no host: not javascript:, data:, a bare word or a host form.
  for (const bad of [
    "javascript:alert(1)//x.y",
    "data:text/html,x",
    "myapp:/callback",
    "com.example.app://evil.example/cb",
    "com.example.app:/cb#frag",
  ]) {
    const r = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "x",
        redirect_uris: [bad],
        token_endpoint_auth_method: "none",
      }),
    });
    assert.equal(r.status, 400, bad);
  }
});

test("sign in as yourself needs a loopback redirect and scope 'account' on its own", {
  skip,
}, async () => {
  const r = await fetch(`${base}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Some website",
      redirect_uris: ["https://evil.example/cb", "http://127.0.0.1/cb"],
      token_endpoint_auth_method: "none",
    }),
  });
  const { client_id } = (await r.json()) as { client_id: string };
  const authorize = (redirect: string, scope: string) => {
    const u = new URL(`${base}/oauth/authorize`);
    u.search = new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: redirect,
      code_challenge: "x".repeat(43),
      code_challenge_method: "S256",
      scope,
    }).toString();
    return fetch(u, { redirect: "manual" });
  };
  const web = await authorize("https://evil.example/cb", "account");
  const loc = new URL(web.headers.get("location") ?? "");
  assert.equal(loc.origin, "https://evil.example");
  assert.equal(loc.searchParams.get("error"), "invalid_scope");
  const mixed = await authorize("http://127.0.0.1:4000/cb", "mail account");
  assert.equal(
    new URL(mixed.headers.get("location") ?? "").searchParams.get("error"),
    "invalid_scope",
  );
  // The ordinary agent flow on the same client still works.
  const agent = await authorize("https://evil.example/cb", "mail");
  assert.equal(new URL(agent.headers.get("location") ?? "", base).pathname, "/admin/connect");
});

test("a viewer can sign in to the app as themselves, but can't approve AI agents", {
  skip,
}, async () => {
  const email = `viewer-${randomUUID().slice(0, 8)}@example.test`;
  const [u] = await pg.db
    .insert(users)
    .values({ email, passwordHash: await hashPassword("e2e-password-123") })
    .returning();
  await pg.db.insert(memberships).values({ orgId, userId: u!.id, role: "viewer" });
  try {
    const r = await fetch(`${base}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "e2e-password-123" }),
    });
    const viewer = (r.headers.get("set-cookie") ?? "").split(";")[0] as string;
    const t = await signIn(await registerDesktop(), viewer);
    const me = await api("GET", "/auth/me", undefined, { bearer: t.access_token });
    assert.equal(me.user.role, "viewer");

    const clientId = await registerDesktop();
    const a = new URL(`${base}/oauth/authorize`);
    a.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: "y".repeat(43),
      code_challenge_method: "S256",
      scope: "mail",
    }).toString();
    const id =
      new URL(
        (await fetch(a, { redirect: "manual" })).headers.get("location") ?? "",
        base,
      ).searchParams.get("request") ?? "";
    await assert.rejects(api("GET", `/oauth/requests/${id}`, undefined, { cookie: viewer }), {
      status: 403,
    });
  } finally {
    await pg.db.delete(users).where(eq(users.email, email));
  }
});

test("mail changes: new, read, moved and deleted, and nothing skipped by a slow transaction", {
  skip,
}, async () => {
  const first = await api("GET", "/mail/changes");
  assert.equal(first.reset, true);
  let cursor: string = first.cursor;
  const next = async () => {
    const r = await api("GET", `/mail/changes?cursor=${encodeURIComponent(cursor)}`);
    assert.equal(r.reset, false);
    cursor = r.cursor;
    return r as {
      changed: Array<{ id: number; unread: boolean; folders: string[] }>;
      deleted: number[];
    };
  };

  const id1 = await addMessage("Hello");
  const id2 = await addMessage("Second");
  let r = await next();
  assert.deepEqual(r.changed.map((m) => m.id).sort(), [id1, id2].sort());
  assert.deepEqual(r.changed.find((m) => m.id === id1)?.folders, ["INBOX"]);

  r = await next();
  assert.equal(r.changed.length, 0, "nothing new");

  await deps.db.execute(sql`UPDATE messages SET seen = true WHERE id = ${id1}`);
  await deps.db.execute(sql`UPDATE messages SET sorted_at = now() WHERE id = ${id2}`); // not visible
  r = await next();
  assert.deepEqual(
    r.changed.map((m) => [m.id, m.unread]),
    [[id1, false]],
  );

  // A transaction that started earlier but commits later must still be delivered.
  const slow = await pg.client.reserve();
  try {
    await slow`BEGIN`;
    const [row] = await slow`
      INSERT INTO messages (account_id, remote_id, date, subject)
      VALUES (${accountId}, ${`r-${randomUUID()}`}, now(), 'Slow') RETURNING id`;
    const slowId = Number(row?.id);
    const id3 = await addMessage("Fast"); // commits first
    r = await next();
    assert.ok(
      !r.changed.some((m) => m.id === id3 || m.id === slowId),
      "held until the slow one ends",
    );
    await slow`COMMIT`;
    r = await next();
    assert.deepEqual(r.changed.map((m) => m.id).sort(), [id3, slowId].sort());
  } finally {
    slow.release();
  }

  await deps.db.execute(sql`DELETE FROM message_folders WHERE message_id = ${id2}`);
  await deps.db.execute(sql`DELETE FROM messages WHERE id = ${id2}`);
  r = await next();
  assert.deepEqual(r.deleted, [id2]);

  // A cursor that isn't ours, or is too old, asks for a reload.
  const bad = await api("GET", "/mail/changes?cursor=nonsense");
  assert.equal(bad.reset, true);
  const old = Buffer.from(`1.1.0.${Date.now() - 40 * 86_400_000}`).toString("base64url");
  assert.equal((await api("GET", `/mail/changes?cursor=${old}`)).reset, true);
});

test("the change log keeps 30 days: older rows are trimmed", { skip }, async () => {
  const old = (await deps.db.execute(sql`
    INSERT INTO mail_changes (account_id, message_id, at)
    VALUES (${accountId}, 0, now() - interval '40 days') RETURNING seq`)) as unknown as Array<{
    seq: string;
  }>;
  const recent = (await deps.db.execute(sql`
    INSERT INTO mail_changes (account_id, message_id) VALUES (${accountId}, 0) RETURNING seq`)) as unknown as Array<{
    seq: string;
  }>;
  assert.ok((await trimMailChanges(deps.db)) >= 1);
  const left = (await deps.db.execute(sql`
    SELECT seq FROM mail_changes WHERE seq IN (${old[0]?.seq}, ${recent[0]?.seq})`)) as unknown as Array<{
    seq: string;
  }>;
  assert.deepEqual(
    left.map((r) => String(r.seq)),
    [String(recent[0]?.seq)],
  );
});

test("live events: an app hears that mail changed in its mailboxes", { skip }, async () => {
  const t = await signIn(await registerDesktop());
  const ac = new AbortController();
  const res = await fetch(`${base}/api/v1/events`, {
    headers: { authorization: `Bearer ${t.access_token}` },
    signal: ac.signal,
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const dec = new TextDecoder();
  let buf = "";
  const waitFor = async (re: RegExp) => {
    const deadline = Date.now() + 5000;
    while (!re.test(buf)) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${re}; got ${buf}`);
      const { value, done } = await reader.read();
      if (done) throw new Error("stream ended");
      buf += dec.decode(value);
    }
  };
  try {
    await waitFor(/event: ready/);
    await addMessage("Ping");
    await waitFor(/event: mail\ndata: (\{.*\})/);
    const data = JSON.parse(/event: mail\ndata: (\{.*\})/.exec(buf)?.[1] ?? "{}");
    assert.deepEqual(data.accounts, [accountId]);
  } finally {
    ac.abort();
  }
  assert.equal(await status("/events", "cmcp_ut_nope"), 401);
});

test("the desktop window may call /api/v1 cross-origin with its token; other origins may not", {
  skip,
}, async () => {
  const pre = await fetch(`${base}/api/v1/auth/me`, {
    method: "OPTIONS",
    headers: {
      origin: "tauri://localhost",
      "access-control-request-method": "GET",
      "access-control-request-headers": "authorization",
    },
  });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), "tauri://localhost");
  assert.match(pre.headers.get("access-control-allow-headers") ?? "", /authorization/);
  assert.equal(pre.headers.get("access-control-allow-credentials"), null);

  const t = await signIn(await registerDesktop());
  const ok = await fetch(`${base}/api/v1/auth/me`, {
    headers: { origin: "http://tauri.localhost", authorization: `Bearer ${t.access_token}` },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("access-control-allow-origin"), "http://tauri.localhost");

  const web = await fetch(`${base}/api/v1/auth/me`, {
    headers: { origin: "https://evil.example", authorization: `Bearer ${t.access_token}` },
  });
  assert.equal(web.headers.get("access-control-allow-origin"), null);
});
