/**
 * A server on the test database with one person and one mailbox, for trying the desktop app
 * (apps/desktop/test/windows.mjs, apps/desktop/src-tauri/tests/sign_in.rs). The mail is written
 * straight to the database; nothing is fetched or sent. Not a test itself.
 *
 *   node --import tsx test/desktop-server.ts        (in apps/server)
 *
 * Prints {"server","control","cookie"} on one line, then runs until killed. `control` is a second
 * address for the test: /add?from=&subject= adds a new unread message, /consent gives the newest
 * sign-in request, /clicked/… answers (and remembers) a page opened in a browser, /seen lists
 * those (and /signed-in, once an app has used its own sign-in), and /update/… serves the files in
 * UPDATE_DIR.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createDb, eq, memberships, orgs, sql, users } from "@cloud-mail-mcp/db";
import { prepareTestDatabase } from "@cloud-mail-mcp/db/testing";
import { buildApp } from "../src/app";
import { hashPassword } from "../src/auth";
import { config } from "../src/config";

const PORT = Number(process.env.PORT ?? 8898);
const EMAIL = "alex@example.com";
const PASSWORD = randomUUID();

const url = await prepareTestDatabase(config.databaseUrl);
const { db } = createDb(url);
const { app } = await buildApp({
  db,
  config: { ...config, databaseUrl: url, dataDir: join(tmpdir(), "cmcp-desktop-server") },
  masterKey: Buffer.alloc(32, 9),
  masterKeyInfo: { source: "env" },
  logger: false,
});

const seen: string[] = [];
let consent: string | null = null;
app.addHook("onResponse", async (req, rep) => {
  console.error(`${req.method} ${req.url.split("?")[0]} ${rep.statusCode}`);
  const to = String(rep.getHeader("location") ?? "");
  if (to.includes("/connect?request="))
    consent = new URL(to, "http://x").searchParams.get("request");
  if (req.headers.authorization?.startsWith("Bearer ") && rep.statusCode === 200)
    seen.push("/signed-in");
});
await app.listen({ host: "127.0.0.1", port: PORT });
const server = `http://127.0.0.1:${PORT}`;

const [org] = await db
  .insert(orgs)
  .values({ name: `desktop-${randomUUID()}` })
  .returning();
await db.delete(users).where(eq(users.email, EMAIL));
const [user] = await db
  .insert(users)
  .values({ email: EMAIL, name: "Alex", passwordHash: await hashPassword(PASSWORD) })
  .returning();
if (!org || !user) throw new Error("Couldn't create the test person.");
await db.insert(memberships).values({ orgId: org.id, userId: user.id, role: "owner" });
const login = await fetch(`${server}/api/v1/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
});
const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
// A new database: say the setup wizard is done, or the app asks to finish that first.
await fetch(`${server}/api/v1/setup/complete`, {
  method: "POST",
  headers: { cookie: `${cookie}` },
});

const one = async <T>(q: ReturnType<typeof sql>) =>
  ((await db.execute(q)) as unknown as Array<{ id: T }>)[0]?.id as T;
const account = await one<string>(sql`
  INSERT INTO accounts (org_id, module_id, address, credentials_enc, data_key_enc, status)
  VALUES (${org.id}, 'imap', ${EMAIL}, '\\x00', '\\x00', 'ok') RETURNING id`);
const inbox = await one<string>(sql`
  INSERT INTO folders (account_id, path, remote_id, role)
  VALUES (${account}, 'INBOX', 'INBOX', 'inbox') RETURNING id`);

const trash = await one<string>(sql`
  INSERT INTO folders (account_id, path, remote_id, role)
  VALUES (${account}, 'Trash', 'Trash', 'trash') RETURNING id`);

async function add(
  name: string,
  email: string,
  subject: string,
  snippet: string,
  { seen = false, folder = inbox } = {},
) {
  const id = await one<string>(sql`
    INSERT INTO messages (account_id, remote_id, date, subject, from_name, from_email, snippet, seen)
    VALUES (${account}, ${`r-${randomUUID()}`}, now(), ${subject}, ${name}, ${email}, ${snippet}, ${seen})
    RETURNING id`);
  await db.execute(sql`
    INSERT INTO message_folders (account_id, folder_id, message_id, date)
    VALUES (${account}, ${Number(folder)}, ${Number(id)}, now())`);
  // Sync keeps this count; written by hand here.
  if (!seen)
    await db.execute(
      sql`UPDATE folders SET unread_count = unread_count + 1 WHERE id = ${Number(folder)}`,
    );
}
await add("Priya Shah", "priya@example.org", "Planning notes", "Notes from Tuesday.", {
  seen: true,
});
await add("Northwind Billing", "billing@example.com", "Your invoice", "Invoice 1042 is ready.");
await add("Sam Lee", "sam@example.net", "Lunch Thursday?", "Are you free around noon?");

await add("Lakeside Cafe", "hello@example.com", "Old offer", "Last week only.", {
  seen: true,
  folder: trash,
});

createServer(async (req, res) => {
  // A test that waits long between requests would otherwise reuse a connection closed meanwhile.
  res.setHeader("connection", "close");
  const u = new URL(req.url ?? "/", "http://x");
  const json = (v: unknown) =>
    res.setHeader("content-type", "application/json").end(JSON.stringify(v));
  if (u.pathname === "/add") {
    const from = u.searchParams.get("from") ?? "Jordan Diaz";
    await add(from, "jordan@example.org", u.searchParams.get("subject") ?? "Hello", "Just now.");
    return json({ added: true });
  }
  if (u.pathname === "/consent") return json({ request: consent });
  if (u.pathname === "/seen") return json(seen);
  if (u.pathname.startsWith("/update/") && process.env.UPDATE_DIR) {
    const file = await readFile(join(process.env.UPDATE_DIR, basename(u.pathname))).catch(
      () => null,
    );
    console.error(`control ${u.pathname} ${file ? 200 : 404}`);
    res.statusCode = file ? 200 : 404;
    return res.end(file ?? "");
  }
  seen.push(u.pathname);
  res.setHeader("content-type", "text/html").end("<title>Opened</title><p>Opened.</p>");
}).listen(PORT + 1, "127.0.0.1");

console.log(JSON.stringify({ server, control: `http://127.0.0.1:${PORT + 1}`, cookie }));
