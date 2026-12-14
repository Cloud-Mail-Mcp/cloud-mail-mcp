/**
 * The demo's mailboxes: kept in this process's memory, filled with made-up mail, with no
 * connection to any mail server. Mail sent from one demo mailbox to another arrives there; mail to
 * anyone else goes nowhere.
 */
import { randomUUID } from "node:crypto";
import { composeMessage } from "@cloud-mail-mcp/module-imap/compose";
import {
  type Connector,
  defineModule,
  type EmailAddress,
  type FolderRole,
  type MessageEnvelope,
  type MessageFlags,
  type MessageRef,
  MODULE_API_VERSION,
  type ModuleManifest,
  type OutboundMessage,
  type RemoteFolder,
  type SyncCursor,
  type SyncEvent,
} from "@cloud-mail-mcp/module-sdk";
import { z } from "zod";
import { type DemoMail, demoBoxes } from "./mail";

interface Stored {
  raw: Buffer;
  envelope: Omit<MessageEnvelope, "remoteId" | "remoteUid" | "flags">;
  flags: MessageFlags;
}
interface Box {
  /** New after every refill, so the server drops its copy of the old mail. */
  validity: string;
  nextUid: number;
  folders: Map<string, Map<number, Stored>>;
  watchers: Set<() => void>;
}

const ROLES: Record<string, FolderRole> = {
  INBOX: "inbox",
  Sent: "sent",
  Drafts: "drafts",
  Archive: "archive",
  Junk: "spam",
  Trash: "trash",
};
/** Visitors can't fill the server's memory. */
const MAX_BYTES = 25 * 1024 * 1024;
const MAX_FOLDERS = 30;

const boxes = new Map<string, Box>();

const person = (text: string): EmailAddress => {
  const m = /^(.*) <(.+)>$/.exec(text);
  return m?.[2] ? { name: m[1], email: m[2] } : { email: text };
};
const flagsOf = (on: Partial<MessageFlags> = {}): MessageFlags => ({
  seen: false,
  flagged: false,
  answered: false,
  draft: false,
  keywords: [],
  ...on,
});

async function store(
  box: Box,
  folder: string,
  msg: OutboundMessage,
  opts: {
    messageId: string;
    date?: Date;
    flags?: Partial<MessageFlags>;
    headers?: Record<string, string>;
    keepBcc?: boolean;
  },
) {
  const date = opts.date ?? new Date();
  const raw = await composeMessage(msg, opts.messageId, opts.keepBcc ?? false, {
    date,
    headers: opts.headers,
  });
  const used = [...box.folders.values()]
    .flatMap((f) => [...f.values()])
    .reduce((n, m) => n + m.raw.length, 0);
  if (used + raw.length > MAX_BYTES)
    throw new Error("This demo mailbox is full. It empties itself every night.");
  const messages = box.folders.get(folder);
  if (!messages) throw new Error("That folder no longer exists.");
  messages.set(box.nextUid++, {
    raw,
    flags: flagsOf(opts.flags),
    envelope: {
      messageId: opts.messageId,
      inReplyTo: msg.inReplyTo,
      references: msg.references,
      subject: msg.subject,
      date,
      from: msg.from,
      to: msg.to,
      cc: msg.cc ?? [],
      bcc: opts.keepBcc ? (msg.bcc ?? []) : [],
      replyTo: msg.replyTo ?? [],
      size: raw.length,
      hasAttachments: !!msg.attachments?.some((a) => !a.contentId),
      attachments: msg.attachments?.map((a, i) => ({
        partId: String(i + 2),
        filename: a.filename,
        mime: a.contentType,
        size: a.content.length,
        contentId: a.contentId,
        inline: !!a.contentId,
      })),
    },
  });
}

async function fill(address: string, name: string, mail: DemoMail[], box: Box) {
  const now = Date.now();
  const id = (short: string) => `<${short}.${box.validity}@example.com>`;
  for (const m of mail) {
    const from = person(m.from);
    const domain = from.email.split("@")[1];
    const after = (m.after ?? []).map(id);
    await store(
      box,
      m.folder ?? "INBOX",
      {
        from,
        to: [m.to ? person(m.to) : { name, email: address }],
        subject: m.subject,
        text: m.text,
        ...(after.length ? { inReplyTo: after.at(-1), references: after } : {}),
      },
      {
        messageId: id(m.id ?? randomUUID()),
        date: new Date(now - m.hoursAgo * 3600_000),
        flags: { seen: !!m.seen, draft: m.folder === "Drafts" },
        headers: {
          "Authentication-Results": `mx.example.net; spf=pass smtp.mailfrom=${domain}; dkim=pass header.d=${domain}; dmarc=pass header.from=${domain}`,
          ...(m.list ? { "List-Unsubscribe": "<https://example.net/unsubscribe>" } : {}),
        },
      },
    );
  }
}

/** Put the original mail back in every demo mailbox. */
export async function fillDemoMailboxes() {
  for (const [address, { name, mail }] of Object.entries(demoBoxes)) {
    const box: Box = {
      validity: String(Date.now()),
      nextUid: 1,
      folders: new Map(Object.keys(ROLES).map((path) => [path, new Map()])),
      watchers: boxes.get(address)?.watchers ?? new Set(),
    };
    await fill(address, name, mail, box);
    boxes.set(address, box);
    for (const changed of box.watchers) changed();
  }
}

function demoConnector(address: string): Connector {
  const box = () => {
    const b = boxes.get(address);
    if (!b) throw new Error(`${address} isn't a demo mailbox.`);
    return b;
  };
  const open = (folder: { remoteId: string }) => {
    const messages = box().folders.get(folder.remoteId);
    if (!messages) throw new Error("That folder no longer exists.");
    return messages;
  };
  const one = (folder: RemoteFolder, ref: MessageRef) => {
    const m = open(folder).get(ref.remoteUid ?? 0);
    if (!m) throw new Error("That message is no longer in the mailbox.");
    return m;
  };
  const uids = (refs: MessageRef[]) => refs.map((r) => r.remoteUid ?? 0);
  const describe = (path: string): RemoteFolder => {
    const messages = [...(box().folders.get(path)?.values() ?? [])];
    return {
      remoteId: path,
      path,
      delimiter: "/",
      kind: "folder",
      role: ROLES[path],
      selectable: true,
      messageCount: messages.length,
      unreadCount: messages.filter((m) => !m.flags.seen).length,
    };
  };
  const newId = () => `<${randomUUID()}@example.com>`;

  return {
    verify: async () => {
      box();
      return { address };
    },
    listFolders: async () => [...box().folders.keys()].map(describe),

    async *sync(folder, cursor): AsyncIterable<SyncEvent> {
      const b = box();
      const messages = [...open(folder)].sort((x, y) => y[0] - x[0]);
      let high = Number((cursor as SyncCursor | null)?.high ?? 0);
      if (cursor && cursor.validity !== b.validity) {
        yield { type: "reset" };
        high = 0;
      }
      for (const [uid, m] of messages) {
        if (uid > high)
          yield {
            type: "upsert",
            envelope: {
              ...m.envelope,
              remoteId: `${folder.remoteId}:${b.validity}:${uid}`,
              remoteUid: uid,
              flags: m.flags,
            },
          };
        else yield { type: "flags", remoteUid: uid, flags: m.flags };
      }
      yield { type: "present", fromUid: 1, uids: messages.map(([uid]) => uid) };
      yield { type: "cursor", cursor: { validity: b.validity, high: b.nextUid - 1 } };
    },

    fetchMessage: async (folder, ref) => ({ raw: one(folder, ref).raw }),

    async send(msg, sentFolder) {
      const messageId = newId();
      const to = [...msg.to, ...(msg.cc ?? []), ...(msg.bcc ?? [])].map((a) =>
        a.email.toLowerCase(),
      );
      if (sentFolder)
        await store(box(), sentFolder.remoteId, msg, {
          messageId,
          flags: { seen: true },
          keepBcc: true,
        });
      for (const recipient of new Set(to)) {
        const other = boxes.get(recipient);
        if (!other) continue;
        await store(other, "INBOX", msg, { messageId });
        for (const changed of other.watchers) changed();
      }
      return { messageId, accepted: to, rejected: [] };
    },
    async saveDraft(msg, drafts, replace) {
      await store(box(), drafts.remoteId, msg, {
        messageId: newId(),
        flags: { seen: true, draft: true },
        keepBcc: true,
      });
      if (replace?.remoteUid) open(drafts).delete(replace.remoteUid);
    },

    async move(from, refs, to) {
      const [source, target] = [open(from), open(to)];
      for (const uid of uids(refs)) {
        const m = source.get(uid);
        if (!m) continue;
        source.delete(uid);
        target.set(box().nextUid++, m);
      }
    },
    async setFlags(folder, refs, change) {
      const messages = open(folder);
      for (const uid of uids(refs)) {
        const m = messages.get(uid);
        if (!m) continue;
        const off = Object.fromEntries(
          Object.entries(change.remove ?? {})
            .filter(([, on]) => on)
            .map(([flag]) => [flag, false]),
        );
        const keywords = new Set(m.flags.keywords);
        for (const k of change.keywords?.add ?? []) keywords.add(k);
        for (const k of change.keywords?.remove ?? []) keywords.delete(k);
        m.flags = { ...m.flags, ...change.add, ...off, keywords: [...keywords] };
      }
    },
    async expunge(folder, refs) {
      for (const uid of uids(refs)) open(folder).delete(uid);
    },

    async createFolder(path) {
      const { folders } = box();
      if (folders.has(path)) throw new Error("A folder with that name already exists.");
      if (folders.size >= MAX_FOLDERS) throw new Error("This demo mailbox has enough folders.");
      folders.set(path, new Map());
      return describe(path);
    },
    async renameFolder(folder, newPath) {
      const { folders } = box();
      if (folders.has(newPath)) throw new Error("A folder with that name already exists.");
      folders.set(newPath, open(folder));
      folders.delete(folder.remoteId);
      return describe(newPath);
    },
    async deleteFolder(folder) {
      box().folders.delete(folder.remoteId);
    },

    async watch(_folder, onChange) {
      const { watchers } = box();
      watchers.add(onChange);
      return async () => {
        watchers.delete(onChange);
      };
    },
    close: async () => {},
  };
}

export const demoModule = defineModule({
  id: "demo",
  name: "Demo mailbox",
  version: "0.1.0",
  apiVersion: MODULE_API_VERSION,
  kind: "connector",
  description: "Made-up mail in memory. Connects to nothing.",
  auth: [{ type: "password" }],
  configSchema: z.object({}),
  capabilities: {
    folders: true,
    labels: false,
    threads: false,
    serverSearch: false,
    push: "idle",
    send: true,
    drafts: true,
    deleteModes: ["trash", "permanent"],
  },
  create: (ctx) => demoConnector(ctx.address),
}) as unknown as ModuleManifest;
