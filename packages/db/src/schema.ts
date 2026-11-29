/**
 * Cloud Mail MCP database schema. Design rules (see docs/SPEC.md §4 / §4a):
 *  - One shared table per entity (NOT one table per mailbox).
 *  - Every hot mail table's primary key and indexes lead with `account_id`.
 *  - Mail bodies / raw MIME / attachments live in the blob store, not here.
 *  - Normalize first; duplicate only columns that list views need
 *    (from_name/from_email on messages; date/seen on message_folders).
 */
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });
const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });
/** 64-bit transaction id (Postgres 13+), read as a decimal string. */
const xid8 = customType<{ data: string }>({ dataType: () => "xid8" });

const id = () => uuid("id").primaryKey().defaultRandom();
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

// ───────────────────────────── Tenancy & users ─────────────────────────────

export const memberRole = pgEnum("member_role", ["owner", "admin", "member", "viewer"]);

export const orgs = pgTable("orgs", {
  id: id(),
  name: text("name").notNull(),
  createdAt: createdAt(),
});

export const users = pgTable(
  "users",
  {
    id: id(),
    email: text("email").notNull(),
    name: text("name"),
    passwordHash: text("password_hash").notNull(), // argon2id
    totpSecretEnc: bytea("totp_secret_enc"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("users_email_uq").on(sql`lower(${t.email})`)],
);

export const memberships = pgTable(
  "memberships",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: memberRole("role").notNull().default("member"),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.userId] })],
);

// ───────────────────────────── Mail accounts ─────────────────────────────

export const accountStatus = pgEnum("account_status", [
  "pending",
  "syncing",
  "ok",
  "auth_error",
  "throttled",
  "error",
  "disabled",
]);

export const accounts = pgTable(
  "accounts",
  {
    id: id(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    moduleId: text("module_id").notNull(), // e.g. "imap", "msgraph"
    address: text("address").notNull(),
    displayName: text("display_name"),
    /**
     * Tells logins for the same address apart (e.g. "Old host" / "New host" during a move).
     * Defaults to the server name when a second login for an address is added.
     */
    label: text("label"),
    /** Module config + secrets, AES-256-GCM encrypted with the account data key. */
    credentialsEnc: bytea("credentials_enc").notNull(),
    /** Per-account data key, wrapped (encrypted) by the master key. */
    dataKeyEnc: bytea("data_key_enc").notNull(),
    status: accountStatus("status").notNull().default("pending"),
    statusMessage: text("status_message"),
    settings: jsonb("settings").notNull().default({}), // backfill window, storage budget, ...
    instructions: text("instructions"), // guidance shown to agents
    lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("accounts_org_idx").on(t.orgId),
    // Not unique: the same address can be connected through different servers (migrations).
    index("accounts_org_address_idx").on(t.orgId, sql`lower(${t.address})`),
  ],
);

export const folderRole = pgEnum("folder_role", [
  "inbox",
  "sent",
  "drafts",
  "trash",
  "spam",
  "archive",
  "all",
  "important",
  "starred",
]);

export const folders = pgTable(
  "folders",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    remoteId: text("remote_id").notNull(), // IMAP path / provider folder id
    path: text("path").notNull(),
    delimiter: text("delimiter"),
    kind: text("kind").notNull().default("folder"), // "folder" | "label"
    role: folderRole("role"),
    /** Opaque per-module sync cursor (e.g. IMAP {uidValidity, uidNext, highestModseq}). */
    syncCursor: jsonb("sync_cursor"),
    messageCount: integer("message_count").notNull().default(0),
    unreadCount: integer("unread_count").notNull().default(0),
    syncedAt: timestamp("synced_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("folders_account_remote_uq").on(t.accountId, t.remoteId)],
);

// ───────────────────────────── Messages ─────────────────────────────

export const threads = pgTable(
  "threads",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    remoteThreadId: text("remote_thread_id"),
    subject: text("subject"),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }),
    messageCount: integer("message_count").notNull().default(0),
  },
  (t) => [
    index("threads_account_last_idx").on(t.accountId, t.lastMessageAt.desc()),
    uniqueIndex("threads_account_remote_uq").on(t.accountId, t.remoteThreadId),
  ],
);

/** Normalized contacts, shared across an org's accounts. */
export const addresses = pgTable(
  "addresses",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    email: text("email").notNull(), // stored lowercased
    name: text("name"),
  },
  (t) => [uniqueIndex("addresses_org_email_uq").on(t.orgId, t.email)],
);

export const bodyState = pgEnum("body_state", ["none", "fetched", "evicted"]);

export const messages = pgTable(
  "messages",
  {
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    id: bigint("id", { mode: "number" }).generatedAlwaysAsIdentity(),
    threadId: bigint("thread_id", { mode: "number" }),
    /** Stable provider id (IMAP: "<uidValidity>:<uid>" of its primary folder, Gmail: message id). */
    remoteId: text("remote_id").notNull(),
    messageIdHdr: text("message_id_hdr"),
    inReplyTo: text("in_reply_to"),
    subject: text("subject"),
    date: timestamp("date", { withTimezone: true }).notNull(),
    // Denormalized for list views (source of truth: message_addresses role='from')
    fromAddressId: bigint("from_address_id", { mode: "number" }),
    fromName: text("from_name"),
    fromEmail: text("from_email"),
    seen: boolean("seen").notNull().default(false),
    flagged: boolean("flagged").notNull().default(false),
    answered: boolean("answered").notNull().default(false),
    draft: boolean("draft").notNull().default(false),
    keywords: text("keywords").array().notNull().default(sql`'{}'::text[]`),
    snippet: text("snippet"),
    size: integer("size"),
    hasAttachments: boolean("has_attachments").notNull().default(false),
    rawBlobKey: text("raw_blob_key"),
    bodyBlobKey: text("body_blob_key"),
    bodyState: bodyState("body_state").notNull().default("none"),
    headersExtra: jsonb("headers_extra"),
    /** What the message is (AI sorter or a person): tag ids from Settings → AI sorting. */
    tags: text("tags").array().notNull().default(sql`'{}'::text[]`),
    /** When the sorter (sender rules, corrections or AI) looked at it. Null: not yet. */
    sortedAt: timestamp("sorted_at", { withTimezone: true }),
    /** Used by the `postgres` search driver; ignored by other drivers. */
    searchTsv: tsvector("search_tsv"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.id] }),
    uniqueIndex("messages_account_remote_uq").on(t.accountId, t.remoteId),
    index("messages_account_date_idx").on(t.accountId, t.date.desc()),
    // ids come from one sequence, so an id alone identifies a message (used by the API)
    uniqueIndex("messages_id_uq").on(t.id),
    index("messages_account_thread_idx").on(t.accountId, t.threadId),
    index("messages_account_msgid_idx").on(t.accountId, t.messageIdHdr),
    index("messages_search_tsv_idx").using("gin", t.searchTsv),
    index("messages_tags_idx").using("gin", t.tags),
  ],
);

/**
 * Message ↔ folder/label membership. `date` and `seen` are duplicated from
 * `messages` so an inbox page is a single index scan.
 */
export const messageFolders = pgTable(
  "message_folders",
  {
    accountId: uuid("account_id").notNull(),
    folderId: bigint("folder_id", { mode: "number" })
      .notNull()
      .references(() => folders.id, { onDelete: "cascade" }),
    messageId: bigint("message_id", { mode: "number" }).notNull(),
    /** Provider-side position in this folder (IMAP UID). */
    remoteUid: bigint("remote_uid", { mode: "number" }),
    date: timestamp("date", { withTimezone: true }).notNull(),
    seen: boolean("seen").notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.folderId, t.messageId] }),
    index("message_folders_list_idx").on(t.accountId, t.folderId, t.date.desc()),
    index("message_folders_unread_idx").on(t.accountId, t.folderId).where(sql`NOT ${t.seen}`),
    index("message_folders_uid_idx").on(t.folderId, t.remoteUid),
  ],
);

export const addressRole = pgEnum("address_role", ["from", "to", "cc", "bcc", "reply_to"]);

export const messageAddresses = pgTable(
  "message_addresses",
  {
    accountId: uuid("account_id").notNull(),
    messageId: bigint("message_id", { mode: "number" }).notNull(),
    role: addressRole("role").notNull(),
    addressId: bigint("address_id", { mode: "number" })
      .notNull()
      .references(() => addresses.id),
    position: smallint("position").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.messageId, t.role, t.position] }),
    index("message_addresses_addr_idx").on(t.addressId, t.accountId),
  ],
);

export const attachments = pgTable(
  "attachments",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    accountId: uuid("account_id").notNull(),
    messageId: bigint("message_id", { mode: "number" }).notNull(),
    partId: text("part_id").notNull(), // MIME part path, e.g. "2.1"
    filename: text("filename"),
    mime: text("mime"),
    size: integer("size"),
    contentId: text("content_id"), // for inline images
    contentHash: text("content_hash"), // sha256, set once fetched
    blobKey: text("blob_key"), // null until fetched
  },
  (t) => [index("attachments_message_idx").on(t.accountId, t.messageId)],
);

// ───────────────────────────── Agents & permissions ─────────────────────────────

export const agents = pgTable(
  "agents",
  {
    id: id(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    disabled: boolean("disabled").notNull().default(false),
    /** "api_key": created in the admin panel; "oauth": created by approving an app (Claude, ChatGPT…). */
    kind: text("kind").notNull().default("api_key"),
    /** For OAuth agents: the app's client_id (a URL for CIMD clients). */
    oauthClientId: text("oauth_client_id"),
    /** May add mailboxes (they wait for a person to enter the password, unless allowed). */
    canAddAccounts: boolean("can_add_accounts").notNull().default(false),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [index("agents_org_idx").on(t.orgId)],
);

export const apiKeys = pgTable(
  "api_keys",
  {
    id: id(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    prefix: text("prefix").notNull(), // first chars shown in UI, e.g. "cmcp_a1b2"
    keyHash: text("key_hash").notNull(), // sha256 hex
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("api_keys_hash_uq").on(t.keyHash)],
);

export const sendPolicy = pgEnum("send_policy", ["allow", "approve", "deny"]);

/** What an agent may do on one account. Default deny: no grant = no access. */
export const grants = pgTable(
  "grants",
  {
    id: id(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    /** mail:read, mail:draft, mail:send, mail:organize, mail:delete, mail:delete:permanent, folders:manage */
    scopes: text("scopes").array().notNull(),
    folderAllow: text("folder_allow").array(), // glob patterns; null = all
    folderDeny: text("folder_deny").array(),
    sendPolicy: sendPolicy("send_policy").notNull().default("approve"),
    recipientAllow: text("recipient_allow").array(), // domains/addresses; null = any
    rateLimit: jsonb("rate_limit"), // { perMinute, perHour, perDay }
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("grants_agent_account_uq").on(t.agentId, t.accountId)],
);

export const pendingStatus = pgEnum("pending_status", [
  "pending",
  "approved",
  "rejected",
  "executed",
  "failed",
  "expired",
]);

/** Approval queue for held sends / destructive actions. */
export const pendingActions = pgTable(
  "pending_actions",
  {
    id: id(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    grantId: uuid("grant_id").references(() => grants.id, { onDelete: "set null" }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(), // "send" | "reply" | "forward" | "delete" ...
    payload: jsonb("payload").notNull(),
    status: pendingStatus("status").notNull().default("pending"),
    decidedBy: uuid("decided_by").references(() => users.id, { onDelete: "set null" }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    result: jsonb("result"),
    createdAt: createdAt(),
  },
  (t) => [index("pending_actions_org_status_idx").on(t.orgId, t.status, t.createdAt)],
);

/** Append-only audit trail of every allowed and denied action. */
export const auditLog = pgTable(
  "audit_log",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    orgId: uuid("org_id").notNull(),
    actorType: text("actor_type").notNull(), // "user" | "agent" | "system"
    actorId: uuid("actor_id"),
    accountId: uuid("account_id"),
    action: text("action").notNull(), // e.g. "mail.send", "mail.read"
    target: text("target"),
    allowed: boolean("allowed").notNull(),
    detail: jsonb("detail"),
    ip: text("ip"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("audit_org_at_idx").on(t.orgId, t.at.desc()),
    index("audit_actor_idx").on(t.actorId, t.at.desc()),
  ],
);

// ───────────────────────────── Modules & search state ─────────────────────────────

export const modulesInstalled = pgTable(
  "modules_installed",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    moduleId: text("module_id").notNull(),
    version: text("version").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    licenseKey: text("license_key"), // reserved for optional paid modules
    installedAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.moduleId] })],
);

export const searchIndexState = pgTable("search_index_state", {
  accountId: uuid("account_id")
    .primaryKey()
    .references(() => accounts.id, { onDelete: "cascade" }),
  driver: text("driver").notNull(),
  lastIndexedAt: timestamp("last_indexed_at", { withTimezone: true }),
  pendingCount: integer("pending_count").notNull().default(0),
  version: integer("version").notNull().default(1),
});

// ───────────────────────────── Admin sessions & app settings ─────────────────────────────

/** Admin-panel login sessions. The cookie holds the raw token; we store only its sha256. */
export const sessions = pgTable(
  "sessions",
  {
    tokenHash: text("token_hash").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ip: text("ip"),
    userAgent: text("user_agent"),
    createdAt: createdAt(),
  },
  (t) => [index("sessions_user_idx").on(t.userId)],
);

/**
 * Instance-wide settings managed from the admin panel (storage driver, S3 credentials,
 * search driver, sync defaults...). `.env` only holds the database connection.
 * Values flagged secret are stored master-key-encrypted in `secret_enc`.
 */
export const appSettings = pgTable("app_settings", {
  key: text("key").primaryKey(), // e.g. "storage", "search", "sync"
  value: jsonb("value").notNull(), // non-secret part
  secretEnc: bytea("secret_enc"), // encrypted secret part (JSON)
  updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// ───────────────────────────── OAuth (MCP authorization) ─────────────────────────────

/**
 * Apps allowed to start an OAuth sign-in: registered dynamically (RFC 7591) or described by a
 * Client ID Metadata Document (the client_id is an https URL we fetched and verified).
 */
export const oauthClients = pgTable("oauth_clients", {
  clientId: text("client_id").primaryKey(),
  kind: text("kind").notNull(), // "dcr" | "cimd"
  clientName: text("client_name"),
  clientUri: text("client_uri"),
  redirectUris: text("redirect_uris").array().notNull(),
  /** "none" (public, PKCE only), "client_secret_basic" or "client_secret_post". */
  tokenAuthMethod: text("token_auth_method").notNull().default("none"),
  secretHash: text("secret_hash"),
  metadata: jsonb("metadata"),
  fetchedAt: timestamp("fetched_at", { withTimezone: true }),
  createdAt: createdAt(),
});

/** One-time authorization codes (PKCE-bound, short-lived). */
export const oauthCodes = pgTable("oauth_codes", {
  codeHash: text("code_hash").primaryKey(),
  clientId: text("client_id").notNull(),
  /** Null for a sign-in as the person (scope "account", e.g. the desktop app). */
  agentId: uuid("agent_id").references(() => agents.id, { onDelete: "cascade" }),
  userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
  redirectUri: text("redirect_uri").notNull(),
  codeChallenge: text("code_challenge").notNull(),
  resource: text("resource"),
  scope: text("scope"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
});

/** Access + refresh token pairs. Refresh tokens rotate; a reused one revokes its family. */
export const oauthTokens = pgTable(
  "oauth_tokens",
  {
    id: id(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    clientId: text("client_id").notNull(),
    family: uuid("family").notNull(),
    accessHash: text("access_hash").notNull(),
    refreshHash: text("refresh_hash").notNull(),
    resource: text("resource"),
    scope: text("scope"),
    accessExpiresAt: timestamp("access_expires_at", { withTimezone: true }).notNull(),
    refreshExpiresAt: timestamp("refresh_expires_at", { withTimezone: true }).notNull(),
    rotatedAt: timestamp("rotated_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("oauth_tokens_access_uq").on(t.accessHash),
    uniqueIndex("oauth_tokens_refresh_uq").on(t.refreshHash),
    index("oauth_tokens_agent_idx").on(t.agentId),
    index("oauth_tokens_family_idx").on(t.family),
  ],
);

// ───────────────────────────── Migrations (account → account copy) ─────────────────────────────

/**
 * Copies mail from one account to another (e.g. the same address on an old and a new host),
 * optionally both ways and on repeat until it's finished. Never deletes anything.
 */
export const migrations = pgTable(
  "migrations",
  {
    id: id(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    fromAccountId: uuid("from_account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    toAccountId: uuid("to_account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    /** Also copy mail that arrives in `to` back to `from`. */
    twoWay: boolean("two_way").notNull().default(false),
    /** Keep copying new mail every few minutes until finished. */
    continuous: boolean("continuous").notNull().default(true),
    /** "active" (runs), "paused", "finished". */
    status: text("status").notNull().default("active"),
    /** A pass is in progress (set while the worker holds it). */
    running: boolean("running").notNull().default(false),
    /** Per source folder: { "<accountId>|<path>": { uidValidity, lastUid, target, total, copied, skipped, failed } }. */
    state: jsonb("state").notNull().default({}),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    /** When the first full pass finished (everything copied once). */
    initialDoneAt: timestamp("initial_done_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [index("migrations_org_idx").on(t.orgId)],
);

/**
 * Mailboxes waiting for their password: added by an agent (or a spreadsheet import without
 * passwords). Holds no secrets; a person enters the password in the admin panel to finish.
 */
export const accountDrafts = pgTable(
  "account_drafts",
  {
    id: id(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    moduleId: text("module_id").notNull(),
    address: text("address").notNull(),
    displayName: text("display_name"),
    label: text("label"),
    /** Connection settings without secrets (servers, ports, username). */
    config: jsonb("config").notNull().default({}),
    /** The agent that asked for it, and the access it asked for (a grant preset). */
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    access: text("access"),
    note: text("note"),
    createdAt: createdAt(),
  },
  (t) => [index("account_drafts_org_idx").on(t.orgId)],
);

/**
 * Senders whose mail goes straight to Spam (set with "Spam → also future mail from this sender").
 * `pattern` is an address ("deals@shop.example") or a whole domain ("@shop.example").
 */
export const senderRules = pgTable(
  "sender_rules",
  {
    id: id(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    /** The mailbox it applies to; null = every mailbox. */
    accountId: uuid("account_id").references(() => accounts.id, { onDelete: "cascade" }),
    pattern: text("pattern").notNull(),
    action: text("action").notNull().default("spam"),
    createdBy: uuid("created_by"),
    createdAt: createdAt(),
  },
  (t) => [
    index("sender_rules_org_idx").on(t.orgId),
    uniqueIndex("sender_rules_uq").on(t.orgId, sql`coalesce(${t.accountId}::text, '')`, t.pattern),
  ],
);

/**
 * How a person corrected the AI sorter (changed a tag, marked spam / not spam). The latest ones
 * are shown to the model as examples, and a sender with a correction is tagged the same way
 * again without asking the AI.
 */
export const sorterExamples = pgTable(
  "sorter_examples",
  {
    id: id(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    fromEmail: text("from_email").notNull(),
    subject: text("subject"),
    tag: text("tag").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("sorter_examples_uq").on(t.orgId, t.fromEmail)],
);

/**
 * Anthropic API usage per day, feature ("sorter", "chat") and model (instance-wide): tokens, an
 * estimated cost from list prices at the time, and the AI sorter's daily message count.
 */
export const aiUsage = pgTable(
  "ai_usage",
  {
    day: text("day").notNull(), // YYYY-MM-DD (UTC)
    feature: text("feature").notNull().default("sorter"),
    model: text("model").notNull().default(""),
    /** API calls made. */
    requests: integer("requests").notNull().default(0),
    /** Messages the AI sorter tagged. */
    messages: integer("messages").notNull().default(0),
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull().default(0),
    cacheReadTokens: bigint("cache_read_tokens", { mode: "number" }).notNull().default(0),
    cacheWriteTokens: bigint("cache_write_tokens", { mode: "number" }).notNull().default(0),
    /** Estimated cost in millionths of a US dollar. */
    costMicros: bigint("cost_micros", { mode: "number" }).notNull().default(0),
    errors: integer("errors").notNull().default(0),
    lastError: text("last_error"),
  },
  (t) => [primaryKey({ columns: [t.day, t.feature, t.model] })],
);

/**
 * Per-mailbox connection log: syncs, the new-mail (IDLE) connection, logins and server errors,
 * with the server's own words. The newest few hundred per mailbox are kept.
 */
export const accountEvents = pgTable(
  "account_events",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    level: text("level").notNull(), // info | warn | error
    kind: text("kind").notNull(), // sync | idle | login | folders | send
    message: text("message").notNull(),
    detail: jsonb("detail"),
  },
  (t) => [index("account_events_account_idx").on(t.accountId, t.id.desc())],
);

/**
 * Apps a person signed in to as themselves (OAuth scope "account": the desktop app). Unlike
 * agents' tokens, these act with the person's own access on /api/v1. Refresh tokens rotate; a
 * family is one signed-in device, and revoking it signs that device out.
 */
export const userTokens = pgTable(
  "user_tokens",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    clientId: text("client_id").notNull(),
    clientName: text("client_name"),
    family: uuid("family").notNull(),
    accessHash: text("access_hash").notNull(),
    refreshHash: text("refresh_hash").notNull(),
    accessExpiresAt: timestamp("access_expires_at", { withTimezone: true }).notNull(),
    refreshExpiresAt: timestamp("refresh_expires_at", { withTimezone: true }).notNull(),
    rotatedAt: timestamp("rotated_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    ip: text("ip"),
    userAgent: text("user_agent"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("user_tokens_access_uq").on(t.accessHash),
    uniqueIndex("user_tokens_refresh_uq").on(t.refreshHash),
    index("user_tokens_user_idx").on(t.userId),
    index("user_tokens_family_idx").on(t.family),
  ],
);

/**
 * What changed in mail, for apps that keep their own copy (GET /api/v1/mail/changes). Rows are
 * written by triggers on messages and message_folders (see migration 0010), so every code path is
 * covered. `xid` is the writing transaction: readers only take rows from finished transactions,
 * so a change can't be skipped by a slower transaction committing later. Kept for 30 days.
 */
export const mailChanges = pgTable(
  "mail_changes",
  {
    seq: bigint("seq", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    xid: xid8("xid").notNull().default(sql`pg_current_xact_id()`),
    accountId: uuid("account_id").notNull(),
    messageId: bigint("message_id", { mode: "number" }).notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("mail_changes_xid_idx").on(t.xid, t.seq), index("mail_changes_at_idx").on(t.at)],
);
