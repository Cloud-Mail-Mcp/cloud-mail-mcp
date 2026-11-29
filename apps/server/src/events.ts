import { accounts, type Db, eq } from "@cloud-mail-mcp/db";
import type { FastifyBaseLogger } from "fastify";

type Listener = (accountIds: string[]) => void;

/**
 * "Mail changed" signals for live views and the desktop app's notifications. The database
 * triggers on messages send NOTIFY mail_changes '<account id>' when a change commits; one LISTEN
 * connection per server process fans that out to subscribers in the account's organization.
 * Subscribers then ask GET /api/v1/mail/changes for the details.
 */
export class MailEvents {
  private subs = new Map<string, Set<Listener>>(); // orgId → listeners
  private orgOf = new Map<string, string | null>(); // accountId → orgId (null: gone)
  private listening: Promise<{ unlisten: () => Promise<void> }> | null = null;

  constructor(
    private db: Db,
    private log: FastifyBaseLogger,
  ) {}

  private client() {
    return (this.db as unknown as { $client: import("postgres").Sql }).$client;
  }

  private ensureListening() {
    if (this.listening) return;
    this.listening = this.client().listen("mail_changes", (accountId) => {
      void this.dispatch(accountId);
    });
    this.listening.catch((err) => {
      this.log.error({ err }, "couldn't listen for mail changes");
      this.listening = null;
    });
  }

  private async dispatch(accountId: string) {
    let org = this.orgOf.get(accountId);
    if (org === undefined) {
      const [row] = await this.db
        .select({ orgId: accounts.orgId })
        .from(accounts)
        .where(eq(accounts.id, accountId))
        .catch(() => []);
      org = row?.orgId ?? null;
      if (this.orgOf.size > 10_000) this.orgOf.clear();
      this.orgOf.set(accountId, org);
    }
    if (!org) return;
    for (const fn of this.subs.get(org) ?? []) fn([accountId]);
  }

  /** Call `fn` (debounced to one call per `ms`) with the accounts whose mail changed. */
  subscribe(orgId: string, fn: Listener, ms = 500): () => void {
    this.ensureListening();
    let pending = new Set<string>();
    let timer: NodeJS.Timeout | null = null;
    const listener: Listener = (ids) => {
      for (const id of ids) pending.add(id);
      timer ??= setTimeout(() => {
        timer = null;
        const out = [...pending];
        pending = new Set();
        fn(out);
      }, ms);
    };
    const set = this.subs.get(orgId) ?? new Set<Listener>();
    this.subs.set(orgId, set);
    set.add(listener);
    return () => {
      if (timer) clearTimeout(timer);
      set.delete(listener);
      if (!set.size) this.subs.delete(orgId);
    };
  }

  /** Resolves once the LISTEN connection is up (so nothing committed after this is missed). */
  async ready() {
    this.ensureListening();
    await this.listening;
  }

  /** Forget cached account → org lookups (after accounts are added or removed). */
  forget(accountId?: string) {
    if (accountId) this.orgOf.delete(accountId);
    else this.orgOf.clear();
  }

  async close() {
    const l = this.listening;
    this.listening = null;
    this.subs.clear();
    if (l) await (await l.catch(() => null))?.unlisten().catch(() => {});
  }
}
