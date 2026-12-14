/**
 * Fills a demo Cloud Mail MCP (deploy/demo) with made-up mail, for app store reviewers and anyone
 * who wants to look around. Waits for the server, then once:
 *   - creates the owner with a random password nobody knows,
 *   - creates the demo person (DEMO_EMAIL / DEMO_PASSWORD) as a "member": they can read, write and
 *     send mail, but not change settings, mailboxes or agents,
 *   - connects the demo mailboxes, which live on the pretend mail server next to it.
 * After that it puts the original mail back every night, so the demo always looks the same.
 *
 * Everything is fictional (example.com, example.org and example.net). The pretend mail server
 * never delivers outside itself, so nothing sent from the demo reaches anybody.
 */
import { randomUUID } from "node:crypto";
import { createDb, eq, memberships, orgs, users } from "@cloud-mail-mcp/db";
import { ImapFlow } from "imapflow";
import { hashPassword } from "../src/auth";

const need = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}.`);
  return value;
};
const SERVER = process.env.DEMO_SERVER ?? "http://127.0.0.1:8787";
const MAIL_HOST = process.env.DEMO_MAIL_HOST ?? "127.0.0.1";
const IMAP_PORT = Number(process.env.DEMO_IMAP_PORT ?? 3143);
const SMTP_PORT = Number(process.env.DEMO_SMTP_PORT ?? 3025);
const MAIL_PASSWORD = "demo"; // only opens the pretend mailboxes
const EMAIL = (process.env.DEMO_EMAIL ?? "demo@example.com").toLowerCase();
const PASSWORD = need("DEMO_PASSWORD");
const PUBLIC_URL = process.env.DEMO_PUBLIC_URL ?? "";
const FOLDERS = ["Sent", "Drafts", "Archive", "Trash", "Junk"];
const RESET_HOUR_UTC = 8;
if (PASSWORD.length < 12) throw new Error("DEMO_PASSWORD needs at least 12 characters.");

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const log = (text: string) => console.log(`[demo] ${text}`);

interface Mail {
  from: string;
  subject: string;
  text: string;
  hoursAgo: number;
  to?: string;
  id?: string;
  /** Ids of the earlier messages in the conversation, oldest first. */
  after?: string[];
  seen?: boolean;
  list?: boolean;
  folder?: string;
}

const boxes: Record<string, { name: string; label: string; mail: Mail[] }> = {
  "dana@example.com": {
    name: "Dana Lee",
    label: "Work",
    mail: [
      {
        from: "Priya Shah <priya@example.com>",
        subject: "Q3 launch plan",
        hoursAgo: 26,
        id: "launch-1",
        seen: true,
        text: "Hi Dana,\n\nHere's the first pass at the Q3 launch plan. The big open question is whether we ship the onboarding redesign in the same release or hold it for September.\n\nCan you take a look before Thursday's review?\n\nPriya",
      },
      {
        from: "Dana Lee <dana@example.com>",
        to: "Priya Shah <priya@example.com>",
        subject: "Re: Q3 launch plan",
        hoursAgo: 20,
        id: "launch-2",
        after: ["launch-1"],
        seen: true,
        folder: "Sent",
        text: "Thanks Priya, this looks solid. I'd hold the onboarding redesign for September so support has time to update the help center.\n\nOne ask: can we add a rollback plan for the pricing page?\n\nDana",
      },
      {
        from: "Priya Shah <priya@example.com>",
        subject: "Re: Q3 launch plan",
        hoursAgo: 1,
        id: "launch-3",
        after: ["launch-1", "launch-2"],
        text: "Agreed on September. I've added a rollback section (page 4) and moved the pricing page behind a feature flag, so we can switch back in minutes.\n\nI'll send the updated deck to the team this afternoon.\n\nPriya",
      },
      {
        from: "Jordan Kim <jordan@example.com>",
        subject: "Lunch Thursday?",
        hoursAgo: 3,
        text: "Want to grab lunch after the review on Thursday? The new place on 5th has a patio.",
      },
      {
        from: "Sam Seller <sam@example.net>",
        subject: "Quick question about your website",
        hoursAgo: 7,
        text: "Hi Dana, I noticed your site isn't on page one for your main keywords. We can fix that in 30 days, guaranteed.",
      },
      {
        from: "Dana Lee <dana@example.com>",
        to: "Jordan Kim <jordan@example.com>",
        subject: "Notes for the Thursday review",
        hoursAgo: 2,
        seen: true,
        folder: "Drafts",
        text: "Hi Jordan,\n\nThree things to cover on Thursday: the launch date, the rollback plan and who writes the help pages.\n\nDana",
      },
    ],
  },
  "billing@example.org": {
    name: "Billing",
    label: "Billing",
    mail: [
      {
        from: "Marco Rossi <marco@example.org>",
        subject: "Invoice #1042 for October",
        hoursAgo: 2,
        text: "Hi,\n\nInvoice #1042 covers October's design work. Payment terms are net 30.\n\nThanks!\nMarco",
      },
      {
        from: "Ledger Payments <receipts@example.org>",
        subject: "Payment received: $1,250.00",
        hoursAgo: 9,
        seen: true,
        text: "You received a payment of $1,250.00 from Northwind Studio.",
      },
      {
        from: "Avery Chen <avery@example.org>",
        subject: "Contract draft for review",
        hoursAgo: 30,
        seen: true,
        text: "Here's the updated contract with the changes we discussed. Let me know if section 3 works for you.",
      },
    ],
  },
  "dana.lee@example.net": {
    name: "Dana Lee",
    label: "Personal",
    mail: [
      {
        from: "The Weekly Byte <news@example.net>",
        subject: "Issue #87: Building with MCP",
        hoursAgo: 4,
        list: true,
        text: "This week: giving AI agents safe access to your tools, a look at MCP servers, and five reader projects.",
      },
      {
        from: "Rina Park <rina@example.net>",
        subject: "Photos from the weekend",
        hoursAgo: 12,
        text: "The hike was great, thanks for planning it! I'll put the photos in the shared album tonight.\n\nRina",
      },
      {
        from: "Acme Analytics <reports@example.net>",
        subject: "Your weekly traffic report",
        hoursAgo: 28,
        list: true,
        seen: true,
        text: "Visits are up 12% this week. Top page: /pricing.",
      },
    ],
  },
};

function source(box: string, m: Mail, at: Date): Buffer {
  const domain = m.from.match(/@([^>]+)>/)?.[1] ?? "example.com";
  const ids = (m.after ?? []).map((id) => `<${id}.${at.toISOString().slice(0, 10)}@example.com>`);
  const day = at.toISOString().slice(0, 10);
  return Buffer.from(
    [
      `Authentication-Results: mx.example.net; spf=pass smtp.mailfrom=${domain}; dkim=pass header.d=${domain}; dmarc=pass header.from=${domain}`,
      `From: ${m.from}`,
      `To: ${m.to ?? `${boxes[box]?.name} <${box}>`}`,
      `Subject: ${m.subject}`,
      `Date: ${at.toUTCString()}`,
      `Message-ID: <${m.id ? `${m.id}.${day}` : randomUUID()}@example.com>`,
      ...(ids.length ? [`In-Reply-To: ${ids.at(-1)}`, `References: ${ids.join(" ")}`] : []),
      ...(m.list ? ["List-Unsubscribe: <https://example.net/unsubscribe>"] : []),
      "Content-Type: text/plain; charset=utf-8",
      "",
      m.text,
    ].join("\r\n"),
  );
}

/** Put the original mail in every mailbox, replacing whatever visitors left there. */
async function fillMailboxes() {
  for (const [user, box] of Object.entries(boxes)) {
    const imap = new ImapFlow({
      host: MAIL_HOST,
      port: IMAP_PORT,
      secure: false,
      auth: { user, pass: MAIL_PASSWORD },
      logger: false,
    });
    await imap.connect();
    for (const name of FOLDERS) await imap.mailboxCreate(name).catch(() => {});
    for (const folder of await imap.list()) {
      if (folder.path.toUpperCase() !== "INBOX" && !FOLDERS.includes(folder.path)) {
        await imap.mailboxDelete(folder.path).catch(() => {});
        continue;
      }
      const lock = await imap.getMailboxLock(folder.path);
      try {
        if (imap.mailbox && imap.mailbox.exists > 0) await imap.messageDelete("1:*");
      } finally {
        lock.release();
      }
    }
    for (const m of box.mail) {
      const at = new Date(Date.now() - m.hoursAgo * 3600_000);
      const flags = [...(m.seen ? ["\\Seen"] : []), ...(m.folder === "Drafts" ? ["\\Draft"] : [])];
      await imap.append(m.folder ?? "INBOX", source(user, m, at), flags, at);
    }
    await imap.logout();
  }
  log("demo mail is in place");
}

async function setUp() {
  const call = async (method: string, path: string, body?: unknown, cookie?: string) => {
    const res = await fetch(`${SERVER}/api/v1${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(cookie ? { cookie } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return res;
  };

  const { hasUsers } = (await (await call("GET", "/setup/status")).json()) as { hasUsers: boolean };
  if (hasUsers) return log("already set up");

  const created = await call("POST", "/setup", {
    orgName: "Cloud Mail MCP demo",
    name: "Demo owner",
    email: "owner@example.com",
    password: randomUUID() + randomUUID(),
  });
  const cookie = (created.headers.get("set-cookie") ?? "").split(";")[0];
  // Reviewers sign in with the apps, which need the real address. A demo never updates itself.
  await call("PUT", "/settings/general", { publicUrl: PUBLIC_URL, checkForUpdates: false }, cookie);
  for (const [address, box] of Object.entries(boxes)) {
    await call(
      "POST",
      "/accounts",
      {
        moduleId: "imap",
        address,
        displayName: box.name,
        label: box.label,
        config: {
          imap: { host: MAIL_HOST, port: IMAP_PORT, secure: false },
          smtp: { host: MAIL_HOST, port: SMTP_PORT, secure: false },
          username: address,
          password: MAIL_PASSWORD,
        },
      },
      cookie,
    );
  }

  const { db } = createDb(need("DATABASE_URL"));
  const [org] = await db.select().from(orgs);
  const [person] = await db
    .insert(users)
    .values({ email: EMAIL, name: "Dana Lee", passwordHash: await hashPassword(PASSWORD) })
    .returning();
  if (!org || !person) throw new Error("Couldn't create the demo person.");
  await db.insert(memberships).values({ orgId: org.id, userId: person.id, role: "member" });
  const [check] = await db.select().from(memberships).where(eq(memberships.userId, person.id));
  if (check?.role !== "member") throw new Error("The demo person has the wrong role.");

  await call("POST", "/setup/complete", undefined, cookie);
  log(`ready: sign in as ${EMAIL}`);
}

async function until(what: string, ready: () => Promise<unknown>) {
  for (let i = 0; ; i++) {
    try {
      return await ready();
    } catch (err) {
      if (i >= 60) throw new Error(`${what}: ${(err as Error).message}`);
      await sleep(2000);
    }
  }
}

await until("The server didn't start", async () => {
  if (!(await fetch(`${SERVER}/healthz`)).ok) throw new Error("not ready");
});
await until("The pretend mail server didn't start", fillMailboxes);
await setUp();
if (process.argv.includes("--once")) process.exit(0);

for (;;) {
  const next = new Date();
  next.setUTCHours(RESET_HOUR_UTC, 0, 0, 0);
  if (next.getTime() <= Date.now()) next.setUTCDate(next.getUTCDate() + 1);
  await sleep(next.getTime() - Date.now());
  await until("Couldn't reset the demo mail", fillMailboxes);
}
