import {
  type InfiniteData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useSearch } from "wouter";
import { ask, tell } from "../components/ask";
import {
  ComposeDialog,
  type ComposeDraft,
  emptyDraft,
  parseMailto,
  savedDraft,
} from "../components/ComposeDialog";
import { DeleteFolderDialog, NewFolder, RenameFolder } from "../components/FolderTools";
import { Alert, Button, Spinner } from "../components/ui";
import {
  type AccountSummary,
  accountName,
  addr,
  api,
  downloadAttachment,
  fullDate,
  type MailFolder,
  type MailTag,
  type MessageChecks,
  type MessageDetail,
  type MessagePage,
  type MessageSummary,
  shortDate,
  type UnsubscribeOutcome,
} from "../lib/api";

const ROLE_LABEL: Record<string, string> = {
  inbox: "Inbox",
  sent: "Sent",
  drafts: "Drafts",
  archive: "Archive",
  trash: "Trash",
  spam: "Spam",
  all: "All Mail",
  starred: "Starred",
  important: "Important",
};
const ROLE_ORDER = [
  "inbox",
  "starred",
  "important",
  "drafts",
  "sent",
  "archive",
  "all",
  "spam",
  "trash",
];

interface View {
  accountId?: string;
  folder: string; // role, path or id
  label: string;
}

// ───────────────────────────── HTML body (sandboxed) ─────────────────────────────

/**
 * Renders untrusted email HTML in a sandboxed iframe: no scripts, no forms, no same-origin
 * access. Remote images load unless Settings → Mail blocks them (tracking pixels), in which case
 * a CSP keeps them out until the user clicks "Show images".
 */
function HtmlBody({ html }: { html: string }) {
  const prefs = useQuery({
    queryKey: ["settings", "mail"],
    queryFn: () => api<{ value: { blockRemoteImages?: boolean } }>("/settings/mail"),
    staleTime: 60_000,
  });
  const [allowed, setAllowed] = useState(false);
  // Until the preference loads nothing remote is fetched; if it can't load, use the default (show).
  const block = prefs.data?.value.blockRemoteImages === true;
  const showImages = allowed || (!prefs.isLoading && !block);
  const ref = useRef<HTMLIFrameElement>(null);
  const hasRemote = /<img[^>]+src=["']?https?:/i.test(html);
  const csp = showImages
    ? "default-src 'none'; img-src https: http: data: cid:; style-src 'unsafe-inline'; font-src https: data:"
    : "default-src 'none'; img-src data: cid:; style-src 'unsafe-inline'";
  // The trailing style comes after the email's own CSS so it wins: many templates set
  // html/body to height:100%, which would make the page only as tall as the frame and stop it
  // from growing to fit.
  const doc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><base target="_blank"><style>body{font:14px/1.5 system-ui,sans-serif;color:#18181b;margin:0;padding:4px;word-wrap:break-word}img{max-width:100%;height:auto}</style></head><body>${html}<style>html,body{height:auto!important;min-height:0!important;max-height:none!important;overflow:visible!important}</style></body></html>`;

  // Size the frame to its content, and keep doing so as images and fonts load, the window
  // width changes, or a collapsed message is opened.
  const cleanup = useRef<() => void>(() => {});
  useEffect(() => () => cleanup.current(), []);
  const onLoad = () => {
    cleanup.current();
    const f = ref.current;
    const d = f?.contentDocument;
    if (!f || !d?.body) return;
    // Content sized to the window (height:100vh) grows whenever the frame does. Growth that
    // follows our own resize straight away, several times in a row, is that loop: stop there.
    let lastSet = 0;
    let echoes = 0;
    // Email wider than the pane (most newsletters are a fixed 600px): shrink it to fit, as mail
    // apps do, instead of cutting off the right side. Below half size it stays at half and can
    // be scrolled sideways. Re-measured when the pane's width changes or an image loads.
    let scale = 1;
    let fittedWidth = -1;
    const fitWidth = () => {
      const root = d.documentElement;
      const body = d.body.style;
      for (const p of ["transform", "transform-origin", "width", "box-sizing"])
        body.removeProperty(p);
      root.style.removeProperty("overflow-y");
      const avail = root.clientWidth;
      const natural = Math.max(d.body.scrollWidth, root.scrollWidth);
      scale = natural > avail + 1 ? Math.max(0.5, avail / natural) : 1;
      if (scale < 1) {
        body.setProperty("box-sizing", "border-box", "important");
        body.setProperty("width", `${natural}px`, "important");
        body.setProperty("transform", `scale(${scale})`, "important");
        body.setProperty("transform-origin", "0 0", "important");
        // The frame is sized to the shrunken email; the full-size layout below it is empty.
        root.style.setProperty("overflow-y", "hidden", "important");
      }
      fittedWidth = avail;
    };
    const fit = (remeasureWidth = false) => {
      if (remeasureWidth || d.documentElement.clientWidth !== fittedWidth) fitWidth();
      // Sizes inside the body are before shrinking; on-screen rectangles are after.
      const h = Math.max(
        d.body.scrollHeight * scale,
        d.body.getBoundingClientRect().bottom,
        // Content can overflow the body (absolute positioning, floats).
        ...Array.from(d.body.children, (c) => c.getBoundingClientRect().bottom),
        // A wrapper that fills the page with its own scrollbar (pinned to the edges): its
        // content. Smaller scroll boxes inside the email are left as they are.
        ...Array.from(d.body.querySelectorAll("*"))
          .slice(0, 3000)
          .filter(
            (e) =>
              e.scrollHeight > e.clientHeight + 1 &&
              e.clientHeight >= (d.documentElement.clientHeight * 0.8) / scale &&
              /auto|scroll/.test(d.defaultView?.getComputedStyle(e).overflowY ?? ""),
          )
          .map((e) => e.getBoundingClientRect().top + e.scrollHeight * scale),
      );
      const next = Math.ceil(h) + 12;
      const now = performance.now();
      if (next === Number.parseInt(f.style.height || "0", 10)) return;
      if (next > Number.parseInt(f.style.height || "0", 10) && now - lastSet < 100) {
        if (++echoes > 5) return ro.disconnect();
      } else echoes = 0;
      lastSet = now;
      f.style.height = `${next}px`;
    };
    const ro = new ResizeObserver(() => fit());
    fit(true);
    ro.observe(d.body);
    ro.observe(f);
    const onAsset = () => fit(true); // an image can make the email wider
    d.addEventListener("load", onAsset, true); // images, captured
    d.fonts?.ready.then(() => fit(true)).catch(() => {});
    cleanup.current = () => {
      ro.disconnect();
      d.removeEventListener("load", onAsset, true);
    };
  };

  return (
    <div>
      {hasRemote && !showImages && !prefs.isLoading && (
        <div className="mb-2 flex items-center justify-between gap-2 rounded-md bg-zinc-100 px-3 py-2 text-xs text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
          Remote images are blocked to prevent tracking.
          <button
            type="button"
            onClick={() => setAllowed(true)}
            className="font-medium text-blue-600 hover:underline"
          >
            Show images
          </button>
        </div>
      )}
      <iframe
        ref={ref}
        title="Message content"
        // allow-same-origin only so we can measure height; scripts stay disabled.
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
        srcDoc={doc}
        onLoad={onLoad}
        className="w-full rounded-md border border-zinc-200 bg-white dark:border-zinc-700"
        style={{ minHeight: 120 }}
      />
    </div>
  );
}

// ───────────────────────────── Message view ─────────────────────────────

/** What the receiving mail server said about the sender and spam score. */
function ChecksNote({ c }: { c: MessageChecks }) {
  const detail = [
    c.spf && `SPF ${c.spf}`,
    c.dkim && `DKIM ${c.dkim}`,
    c.dmarc && `DMARC ${c.dmarc}`,
    c.spamScore !== null &&
      `spam score ${c.spamScore}${c.spamThreshold !== null ? ` / ${c.spamThreshold}` : ""}`,
  ]
    .filter(Boolean)
    .join(" · ");
  if (c.verdict === "verified")
    return (
      <p className="mb-2 text-xs text-green-700 dark:text-green-400" title={detail}>
        ✓ Sender verified by your mail server
      </p>
    );
  if (c.verdict === "unknown") return null;
  return (
    <div className="mb-3">
      <Alert
        tone={c.verdict === "spam" ? "error" : "warning"}
        title={
          c.verdict === "spam"
            ? "Your mail server's spam filter flagged this message."
            : "The sender couldn't be verified: this may not be who it says it's from."
        }
      >
        Be careful with links, attachments and requests for money or passwords. ({detail})
      </Alert>
    </div>
  );
}

function MessageCard({
  m,
  expanded,
  onToggle,
  onEdit,
}: {
  m: MessageDetail;
  expanded: boolean;
  onToggle: () => void;
  /** Set for unsent drafts. */
  onEdit?: () => void;
}) {
  const [plain, setPlain] = useState(!m.html);
  return (
    <article className="rounded-lg border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-start justify-between gap-3 px-4 py-3 text-left"
        aria-expanded={expanded}
      >
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-zinc-900 dark:text-zinc-100">
            {onEdit && <span className="text-red-600 dark:text-red-400">Draft · </span>}
            {addr(m.from)}{" "}
            <span className="font-normal text-zinc-500 max-sm:hidden">&lt;{m.from?.email}&gt;</span>
          </p>
          {/* Phones: the address and the date on lines of their own, not squeezed beside the name. */}
          {m.from?.email && m.from.email !== addr(m.from) && (
            <p className="truncate text-xs text-zinc-500 sm:hidden">{m.from.email}</p>
          )}
          {expanded ? (
            <p className="truncate text-xs text-zinc-500 max-sm:mt-0.5">
              to {m.to.map(addr).join(", ")}
              {m.cc.length > 0 && <> · cc {m.cc.map(addr).join(", ")}</>}
            </p>
          ) : (
            <p className="truncate text-xs text-zinc-500">{m.snippet}</p>
          )}
          <time className="text-xs text-zinc-500 sm:hidden" dateTime={m.date}>
            {fullDate(m.date)}
          </time>
        </div>
        <time className="shrink-0 text-xs text-zinc-500 max-sm:hidden" dateTime={m.date}>
          {fullDate(m.date)}
        </time>
      </button>
      {expanded && (
        <div className="border-t border-zinc-100 px-4 py-3 dark:border-zinc-800">
          {m.checks && <ChecksNote c={m.checks} />}
          {m.html && (
            <div className="mb-2 text-right">
              <button
                type="button"
                onClick={() => setPlain((p) => !p)}
                className="text-xs text-zinc-500 hover:underline"
              >
                {plain ? "Show formatted" : "Show plain text"}
              </button>
            </div>
          )}
          {m.html && !plain ? (
            <HtmlBody html={m.html} />
          ) : (
            <pre className="whitespace-pre-wrap break-words font-sans text-sm text-zinc-800 dark:text-zinc-200">
              {m.text || "(no text)"}
            </pre>
          )}
          {m.attachments.filter((a) => !a.inline).length > 0 && (
            <ul className="mt-3 flex flex-wrap gap-2">
              {m.attachments
                .filter((a) => !a.inline)
                .map((a) => (
                  <li key={a.id}>
                    <a
                      href={`/api/v1/mail/messages/${m.id}/attachments/${a.id}`}
                      onClick={(e) =>
                        void downloadAttachment(
                          `/mail/messages/${m.id}/attachments/${a.id}`,
                          a.filename ?? "attachment",
                          e,
                        ).catch((err) => tell("Couldn't download the file", (err as Error).message))
                      }
                      className="inline-flex items-center gap-1.5 rounded-md border border-zinc-300 px-2.5 py-1 text-xs text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                    >
                      📎 {a.filename ?? "attachment"}
                      {a.size ? (
                        <span className="text-zinc-400">{Math.ceil(a.size / 1024)} KB</span>
                      ) : null}
                    </a>
                  </li>
                ))}
            </ul>
          )}
          {onEdit && (
            <div className="mt-3">
              <Button onClick={onEdit}>Edit and send</Button>
            </div>
          )}
        </div>
      )}
    </article>
  );
}

/** Leave the mailing list a message came from (List-Unsubscribe). */
function UnsubscribeButton({
  m,
  busy,
  onUnsubscribe,
}: {
  m: MessageDetail;
  busy: boolean;
  onUnsubscribe: () => void;
}) {
  const u = m.unsubscribe!;
  const sender = m.from?.name || m.from?.email || "this sender";
  if (u.unsubscribedAt)
    return (
      <Button
        variant="secondary"
        disabled
        title={`Unsubscribed ${new Date(u.unsubscribedAt).toLocaleString()}`}
      >
        Unsubscribed
      </Button>
    );
  if (u.method === "website" && u.website)
    return (
      <a
        href={u.website}
        target="_blank"
        rel="noopener noreferrer nofollow"
        title={`Opens ${sender}'s unsubscribe page`}
        className="inline-flex items-center justify-center rounded-md border border-zinc-300 bg-white px-3.5 py-2 text-sm font-medium text-zinc-800 hover:bg-zinc-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100 dark:hover:bg-zinc-800"
      >
        Unsubscribe ↗
      </a>
    );
  return (
    <Button
      variant="secondary"
      busy={busy}
      title={
        u.method === "one_click"
          ? `Unsubscribe from ${sender} with their one-click link`
          : `Send ${sender} an unsubscribe email`
      }
      onClick={async () => {
        const yes = await ask({
          title: `Unsubscribe from ${sender}?`,
          body:
            u.method === "one_click"
              ? "Cloud Mail MCP will use the sender's one-click unsubscribe link."
              : "Cloud Mail MCP will send the sender an unsubscribe email from this account.",
          action: "Unsubscribe",
        });
        if (yes) onUnsubscribe();
      }}
    >
      Unsubscribe
    </Button>
  );
}

type RemoveKind = "trash" | "archive" | "spam" | "notspam" | "move";

/** Spam, with the option to send the sender's future mail to Spam too. */
function SpamMenu({ sender, onSpam }: { sender?: string; onSpam: (block: boolean) => void }) {
  return (
    <details className="relative">
      <summary className="inline-flex cursor-pointer list-none items-center justify-center rounded-md border border-zinc-300 bg-white px-3.5 py-2 text-sm font-medium text-zinc-800 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100 dark:hover:bg-zinc-800">
        Spam ▾
      </summary>
      <div className="absolute right-0 z-10 mt-1 w-64 rounded-md border border-zinc-200 bg-white p-1 text-sm shadow-lg dark:border-zinc-700 dark:bg-zinc-900">
        <button
          type="button"
          onClick={() => onSpam(false)}
          className="block w-full rounded px-3 py-2 text-left hover:bg-zinc-100 dark:hover:bg-zinc-800"
        >
          Move to Spam
        </button>
        {sender && (
          <button
            type="button"
            onClick={() => onSpam(true)}
            className="block w-full rounded px-3 py-2 text-left hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            Move to Spam, and always send mail from{" "}
            <span className="break-all font-medium">{sender}</span> there
          </button>
        )}
      </div>
    </details>
  );
}

function Reader({
  id,
  onClose,
  onEditDraft,
  onChanged,
  onRemove,
  tags,
  foldersOf,
  wide,
  onToggleWide,
}: {
  id: number;
  onClose: () => void;
  /** Open an unsent draft for writing. */
  onEditDraft: (m: MessageDetail) => void;
  /** Reading across the whole page, with the folder and message lists hidden. */
  wide: boolean;
  onToggleWide: () => void;
  onChanged: () => void;
  /** Delete, archive or spam: the page hides the message and opens the next one right away. */
  onRemove: (kind: RemoveKind, opts?: { blockSender?: boolean; folder?: number }) => void;
  tags: MailTag[];
  /** Folders of each mailbox, for "Move to…". */
  foldersOf: (accountId: string) => MailFolder[];
}) {
  const qc = useQueryClient();
  const thread = useQuery({
    queryKey: ["thread", id],
    queryFn: () => api<{ messages: MessageDetail[] }>(`/mail/messages/${id}/thread`),
  });
  const [open, setOpen] = useState<Set<number>>(new Set([id]));
  const [replying, setReplying] = useState(false);
  const [reply, setReply] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  /** Phones: the less-used actions, folded away under More. */
  const [more, setMore] = useState(false);
  const msgs = thread.data?.messages ?? [];
  const current = msgs.find((m) => m.id === id) ?? msgs.at(-1);

  useEffect(() => {
    setOpen(new Set([id]));
    setReplying(false);
    setReply("");
    setNote(null);
    setErr(null);
    setMore(false);
  }, [id]);

  const act = useMutation({
    mutationFn: async (a: { kind: "read" | "unread" | "flag" | "unflag" }) => {
      const body =
        a.kind === "read" || a.kind === "unread"
          ? { read: a.kind === "read" }
          : { flagged: a.kind === "flag" };
      return api("/mail/messages/mark", { method: "POST", body: { ids: [id], ...body } });
    },
    onMutate: () => setErr(null),
    onSuccess: async () => {
      onChanged();
      await qc.invalidateQueries({ queryKey: ["thread", id] });
    },
    onError: (e) => setErr((e as Error).message),
  });
  const unsubscribe = useMutation({
    mutationFn: (messageId: number) =>
      api<UnsubscribeOutcome>(`/mail/messages/${messageId}/unsubscribe`, { method: "POST" }),
    onMutate: () => {
      setErr(null);
      setNote(null);
    },
    onSuccess: (r, messageId) => {
      setNote(r.note);
      if (r.status === "unsubscribed") {
        const at = new Date().toISOString();
        qc.setQueryData<{ messages: MessageDetail[] }>(
          ["thread", id],
          (t) =>
            t && {
              messages: t.messages.map((m) =>
                m.id === messageId && m.unsubscribe
                  ? { ...m, unsubscribe: { ...m.unsubscribe, unsubscribedAt: at } }
                  : m,
              ),
            },
        );
      }
      void qc.invalidateQueries({ queryKey: ["thread", id] });
    },
    onError: (e) => setErr((e as Error).message),
  });
  const retag = useMutation({
    mutationFn: (tag: string) =>
      api("/mail/messages/tags", { method: "POST", body: { ids: [id], tags: tag ? [tag] : [] } }),
    onMutate: () => setErr(null),
    onSuccess: async () => {
      onChanged();
      await qc.invalidateQueries({ queryKey: ["thread", id] });
      await qc.invalidateQueries({ queryKey: ["mail-tags"] });
    },
    onError: (e) => setErr((e as Error).message),
  });
  const send = useMutation({
    mutationFn: () => api(`/mail/messages/${id}/reply`, { method: "POST", body: { text: reply } }),
    onSuccess: () => {
      setReplying(false);
      setReply("");
      setNote("Reply sent.");
      onChanged();
    },
    onError: (e) => setErr((e as Error).message),
  });

  // Phones: a way back even while the message loads, or when it couldn't be opened.
  const back = (
    <button
      type="button"
      onClick={onClose}
      className="-ml-2 mb-2 flex h-11 items-center gap-1 rounded-full pr-3 pl-1 text-base font-medium text-blue-600 lg:hidden dark:text-blue-400"
    >
      <span aria-hidden="true">‹</span> Back
    </button>
  );
  if (thread.isLoading)
    return (
      <>
        {back}
        <Spinner />
      </>
    );
  if (thread.error)
    return (
      <>
        {back}
        <Alert tone="error" title="Couldn't open this message">
          {(thread.error as Error).message}
        </Alert>
      </>
    );
  if (!current) return null;

  const iconButton =
    "flex size-11 items-center justify-center rounded-full text-zinc-700 active:bg-zinc-200 dark:text-zinc-200 dark:active:bg-zinc-800";
  return (
    <div className="space-y-3">
      {/* Phones and small tablets: back on the left, the actions used most on the right. */}
      <div className="sticky top-0 z-20 -mx-4 -mt-4 flex items-center gap-1 border-b border-zinc-200 bg-zinc-50/95 px-2 py-1 backdrop-blur sm:-mx-6 sm:-mt-6 lg:hidden dark:border-zinc-800 dark:bg-zinc-950/95">
        <button
          type="button"
          onClick={onClose}
          className="flex h-11 items-center gap-1 rounded-full pr-3 pl-1 text-base font-medium text-blue-600 active:bg-zinc-200 dark:text-blue-400 dark:active:bg-zinc-800"
        >
          <svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true" className="size-6">
            <path d="M12.8 4.2a.75.75 0 0 1 0 1.06L8.06 10l4.74 4.74a.75.75 0 1 1-1.06 1.06l-5.27-5.27a.75.75 0 0 1 0-1.06l5.27-5.27a.75.75 0 0 1 1.06 0Z" />
          </svg>
          Back
        </button>
        <span className="flex-1" />
        {!current.draft && (
          <button
            type="button"
            onClick={() => onRemove("archive")}
            aria-label="Archive"
            className={iconButton}
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinejoin="round"
              strokeLinecap="round"
              aria-hidden="true"
              className="size-6"
            >
              <path d="M3.5 5h17v4h-17zM5 9v10h14V9M10 13h4" />
            </svg>
          </button>
        )}
        <button
          type="button"
          onClick={() => onRemove("trash")}
          aria-label="Delete"
          className={iconButton}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinejoin="round"
            strokeLinecap="round"
            aria-hidden="true"
            className="size-6"
          >
            <path d="M4 7h16M9.5 7V4.5h5V7M6 7l1 13h10l1-13M10 11v5M14 11v5" />
          </svg>
        </button>
        <button
          type="button"
          onClick={() => setMore((m) => !m)}
          aria-label="More actions"
          aria-expanded={more}
          aria-controls="message-actions"
          className={`${iconButton} ${more ? "bg-zinc-200 dark:bg-zinc-800" : ""}`}
        >
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className="size-6">
            <circle cx="5.5" cy="12" r="1.8" />
            <circle cx="12" cy="12" r="1.8" />
            <circle cx="18.5" cy="12" r="1.8" />
          </svg>
        </button>
      </div>
      <div className="flex flex-wrap items-start justify-between gap-2 max-lg:pt-1">
        <div className="min-w-0 max-lg:w-full">
          <button
            type="button"
            onClick={onToggleWide}
            title={
              wide
                ? "Show the folders and message list again (E)"
                : "Read across the whole page (E)"
            }
            className="mb-1 hidden text-xs text-zinc-500 hover:underline lg:inline"
          >
            {wide ? "← Show list" : "Expand ⤢"}
          </button>
          <h2 className="text-lg font-semibold text-zinc-900 max-lg:text-xl max-lg:leading-snug dark:text-zinc-50">
            {current.subject || "(no subject)"}
          </h2>
          <p className="text-xs text-zinc-500 max-lg:mt-1">
            {current.account}
            {current.accountLabel && <> ({current.accountLabel})</>} · {current.folders.join(", ")}
            {msgs.length > 1 && <> · {msgs.length} messages</>}
          </p>
          {tags.length > 0 && (
            <label className="mt-1 inline-flex items-center gap-1.5 text-xs text-zinc-500">
              Kind:
              <select
                value={current.tags[0] ?? ""}
                disabled={retag.isPending}
                onChange={(e) => retag.mutate(e.target.value)}
                title="Changing it teaches the AI sorter about this sender"
                className="rounded border border-zinc-300 bg-white px-1 py-0.5 text-xs text-zinc-700 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
              >
                <option value="">Not tagged</option>
                {tags.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        <div
          id="message-actions"
          className={`flex-wrap gap-1.5 max-lg:w-full max-lg:gap-2 ${more ? "flex" : "hidden lg:flex"}`}
        >
          <Button
            variant="secondary"
            onClick={() => act.mutate({ kind: current.unread ? "read" : "unread" })}
          >
            Mark {current.unread ? "read" : "unread"}
          </Button>
          <Button
            variant="secondary"
            onClick={() => act.mutate({ kind: current.flagged ? "unflag" : "flag" })}
          >
            {current.flagged ? "Unflag" : "Flag"}
          </Button>
          {current.unsubscribe && (
            <UnsubscribeButton
              m={current}
              busy={unsubscribe.isPending}
              onUnsubscribe={() => unsubscribe.mutate(current.id)}
            />
          )}
          {!current.draft && (
            <Button
              variant="secondary"
              className="max-lg:hidden"
              onClick={() => onRemove("archive")}
            >
              Archive
            </Button>
          )}
          <select
            aria-label="Move to folder"
            value=""
            onChange={(e) => e.target.value && onRemove("move", { folder: Number(e.target.value) })}
            className="rounded-md border border-zinc-300 bg-white px-2 py-2 text-sm font-medium text-zinc-800 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
          >
            <option value="">Move to…</option>
            {foldersOf(current.accountId)
              .filter(
                (f) => f.role !== "all" && f.role !== "drafts" && !current.folders.includes(f.path),
              )
              .map((f) => (
                <option key={f.id} value={f.id}>
                  {f.role ? (ROLE_LABEL[f.role] ?? f.path) : f.path}
                </option>
              ))}
          </select>
          {current.draft ? null : current.folders.some((f) =>
              /^(spam|junk|\[gmail\]\/spam)$/i.test(f),
            ) ? (
            <Button variant="secondary" onClick={() => onRemove("notspam")}>
              Not spam
            </Button>
          ) : (
            <SpamMenu
              sender={current.from?.email}
              onSpam={(block) => onRemove("spam", { blockSender: block })}
            />
          )}
          <Button
            variant="secondary"
            className="max-lg:hidden"
            onClick={() => onRemove("trash")}
            title="Delete (Delete key)"
            aria-keyshortcuts="Delete"
          >
            Delete
          </Button>
        </div>
      </div>
      {err && <Alert tone="error" title={err} />}
      {note && <Alert tone="success" title={note} />}
      {msgs.map((m) => (
        <MessageCard
          key={m.id}
          onEdit={m.draft ? () => onEditDraft(m) : undefined}
          m={m}
          expanded={open.has(m.id) || msgs.length === 1}
          onToggle={() =>
            setOpen((s) => {
              const n = new Set(s);
              n.has(m.id) ? n.delete(m.id) : n.add(m.id);
              return n;
            })
          }
        />
      ))}
      {current.draft ? null : replying ? (
        <form
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            send.mutate();
          }}
          className="space-y-2"
        >
          <label htmlFor="reply" className="text-sm font-medium text-zinc-800 dark:text-zinc-200">
            Reply to {addr(current.replyTo[0] ?? current.from)}
          </label>
          <textarea
            id="reply"
            value={reply}
            onChange={(e) => setReply(e.target.value)}
            rows={6}
            className="w-full rounded-md border border-zinc-300 bg-white p-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
          />
          <div className="flex gap-2">
            <Button type="submit" busy={send.isPending} disabled={!reply.trim()}>
              Send reply
            </Button>
            <Button type="button" variant="ghost" onClick={() => setReplying(false)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <Button variant="secondary" onClick={() => setReplying(true)}>
          Reply
        </Button>
      )}
    </div>
  );
}

// ───────────────────────────── Page ─────────────────────────────

export function MailPage() {
  const qc = useQueryClient();
  const accountsQ = useQuery({
    queryKey: ["accounts"],
    queryFn: () => api<{ accounts: AccountSummary[] }>("/accounts"),
  });
  const foldersQ = useQuery({
    queryKey: ["mail-folders"],
    queryFn: () => api<{ folders: MailFolder[] }>("/mail/folders"),
  });
  const tagsQ = useQuery({
    queryKey: ["mail-tags"],
    queryFn: () => api<{ enabled: boolean; tags: MailTag[] }>("/mail/tags"),
    staleTime: 30_000,
  });
  const tagList = tagsQ.data?.tags ?? [];
  const tagName = (id: string) => tagList.find((t) => t.id === id)?.name ?? id;
  // The filter shows once anything is tagged (or the AI sorter is on).
  const showTags = !!tagsQ.data?.enabled || tagList.some((t) => t.inbox > 0);
  const [tag, setTag] = useState<string>("");
  const [view, setView] = useState<View>({ folder: "inbox", label: "All inboxes" });
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [composing, setComposing] = useState<ComposeDraft | null>(null);
  const [sentNote, setSentNote] = useState<string | null>(null);
  // /mail?compose=mailto:… starts a new message (a mailto: link opened with the desktop app);
  // /mail?open=<id> opens a message (a desktop notification was clicked).
  const qs = useSearch();
  const [, navigate] = useLocation();
  useEffect(() => {
    const p = new URLSearchParams(qs);
    const link = p.get("compose");
    const open = Number(p.get("open"));
    if (link === null && !open) return;
    if (link !== null) setComposing(parseMailto(link));
    if (open) setSelected(open);
    navigate("/mail", { replace: true });
  }, [qs, navigate]);
  const [selected, setSelected] = useState<number | null>(null);
  // Expanded reading: the open message across the whole page (remembered).
  const [wide, setWide] = useState(() => {
    try {
      return localStorage.getItem("cloud-mail-mcp.wide-reader") === "1";
    } catch {
      return false;
    }
  });
  const toggleWide = () =>
    setWide((w) => {
      try {
        localStorage.setItem("cloud-mail-mcp.wide-reader", w ? "0" : "1");
      } catch {}
      return !w;
    });
  const readingWide = wide && selected !== null;
  // Multi-select: checked rows, and the last row clicked (shift-click selects the range to it).
  const [checked, setChecked] = useState<Set<number>>(new Set());
  const [anchor, setAnchor] = useState<number | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const byAccountRef = useRef<Map<string, MailFolder[]>>(new Map());
  const [sort, setSort] = useState<string>(() => {
    try {
      return localStorage.getItem("cloud-mail-mcp.sort") ?? "date:desc";
    } catch {
      return "date:desc";
    }
  });
  const changeSort = (v: string) => {
    setSort(v);
    setSelected(null);
    setChecked(new Set());
    try {
      localStorage.setItem("cloud-mail-mcp.sort", v);
    } catch {
      // storage unavailable (private mode): keep it for this session only
    }
  };
  const [sortField, sortOrder] = sort.split(":") as [string, string];
  const [unreadOnly, setUnreadOnly] = useState<boolean>(() => {
    try {
      return localStorage.getItem("cloud-mail-mcp.unreadOnly") === "1";
    } catch {
      return false;
    }
  });
  const toggleUnread = () => {
    const v = !unreadOnly;
    setUnreadOnly(v);
    setSelected(null);
    setChecked(new Set());
    try {
      localStorage.setItem("cloud-mail-mcp.unreadOnly", v ? "1" : "0");
    } catch {
      // storage unavailable: keep it for this visit only
    }
  };

  const listKey = ["mail-list", view.accountId ?? "all", view.folder, query, sort, unreadOnly, tag];
  const list = useInfiniteQuery({
    queryKey: listKey,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => {
      const p = new URLSearchParams();
      if (view.accountId) p.set("accountId", view.accountId);
      if (pageParam) p.set("cursor", pageParam);
      p.set("limit", "50");
      p.set("sort", sortField);
      p.set("order", sortOrder);
      if (query) {
        p.set("q", `${query}${unreadOnly ? " is:unread" : ""}${tag ? ` tag:${tag}` : ""}`);
        return api<MessagePage>(`/mail/search?${p}`);
      }
      p.set("folder", view.folder);
      if (unreadOnly) p.set("unread", "true");
      if (tag) p.set("tag", tag);
      return api<MessagePage>(`/mail/messages?${p}`);
    },
    getNextPageParam: (last) => last.nextCursor,
  });
  // Messages deleted/archived from here disappear at once; the server call runs behind.
  const [removed, setRemoved] = useState<Set<number>>(new Set());
  const [removeErr, setRemoveErr] = useState<string | null>(null);
  const rows: MessageSummary[] = useMemo(
    () => (list.data?.pages.flatMap((p) => p.messages) ?? []).filter((m) => !removed.has(m.id)),
    [list.data, removed],
  );

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["mail-list"] });
    qc.invalidateQueries({ queryKey: ["mail-folders"] });
    qc.invalidateQueries({ queryKey: ["mail-tags"] });
  };

  /** A message was sent or saved. The draft it was written from is gone (or has a new copy). */
  const finishCompose = (note: string, draftId?: number) => {
    setComposing(null);
    setSentNote(note);
    setTimeout(() => setSentNote(null), 6000);
    if (selected === draftId) setSelected(null);
    refresh();
    if (selected != null) qc.invalidateQueries({ queryKey: ["thread", selected] });
    // The new copy in Sent or Drafts shows up once the mailbox has synced.
    setTimeout(refresh, 5000);
  };

  const viewFolder = (foldersQ.data?.folders ?? []).find((f) => String(f.id) === view.folder);
  const inTrash = viewFolder?.role === "trash";
  const inSpam = viewFolder?.role === "spam";
  const confirmErase = async (n: number) =>
    !inTrash ||
    (await ask({
      title: `Permanently delete ${n === 1 ? "this message" : `${n} messages`}?`,
      body: `${n === 1 ? "It's" : "They're"} already in Trash, so this can't be undone.`,
      action: "Delete permanently",
      danger: true,
    }));

  /** Change rows in every cached list at once (instant feedback before the server confirms). */
  const patchRows = (ids: number[], patch: Partial<MessageSummary>) => {
    const set = new Set(ids);
    qc.setQueriesData<InfiniteData<MessagePage>>({ queryKey: ["mail-list"] }, (old) =>
      old
        ? {
            ...old,
            pages: old.pages.map((pg) => ({
              ...pg,
              messages: pg.messages.map((m) => (set.has(m.id) ? { ...m, ...patch } : m)),
            })),
          }
        : old,
    );
  };

  type BulkKind =
    | "read"
    | "unread"
    | "flag"
    | "unflag"
    | "archive"
    | "trash"
    | "move"
    | "spam"
    | "notspam";
  const LABELS: Record<BulkKind, string> = {
    spam: "mark as spam",
    notspam: "mark as not spam",
    read: "mark as read",
    unread: "mark as unread",
    flag: "flag",
    unflag: "unflag",
    archive: "archive",
    trash: "delete",
    move: "move",
  };

  /**
   * Apply an action to messages. Moves (delete/archive/move) hide them at once and, if the open
   * message is among them, open the next one; the server calls run behind (500 per request).
   */
  const act = async (
    ids: number[],
    kind: BulkKind,
    folder?: string | number,
    opts: { blockSender?: boolean } = {},
  ) => {
    if (!ids.length) return;
    if (kind === "trash" && !(await confirmErase(ids.length))) return;
    const removes =
      kind === "archive" ||
      kind === "trash" ||
      kind === "move" ||
      kind === "spam" ||
      kind === "notspam";
    setRemoveErr(null);
    if (removes) {
      const gone = new Set(ids);
      if (selected != null && gone.has(selected)) {
        const i = rows.findIndex((r) => r.id === selected);
        const next =
          rows.slice(i + 1).find((r) => !gone.has(r.id)) ??
          rows
            .slice(0, Math.max(0, i))
            .reverse()
            .find((r) => !gone.has(r.id));
        setSelected(next?.id ?? null);
      }
      setRemoved((s) => new Set([...s, ...ids]));
    }
    setChecked((c) => {
      const n = new Set(c);
      for (const id of ids) n.delete(id);
      return n;
    });
    if (!removes) {
      // Show the new read/flag state right away; the refresh afterwards confirms it.
      patchRows(
        ids,
        kind === "read" || kind === "unread"
          ? { unread: kind === "unread" }
          : { flagged: kind === "flag" },
      );
    }
    setBulkBusy(true);
    try {
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        if (kind === "trash")
          await api("/mail/messages/delete", { method: "POST", body: { ids: chunk } });
        else if (kind === "spam" || kind === "notspam")
          await api("/mail/messages/spam", {
            method: "POST",
            body: { ids: chunk, spam: kind === "spam", blockSender: opts.blockSender },
          });
        else if (removes)
          await api("/mail/messages/move", {
            method: "POST",
            body: { ids: chunk, folder: kind === "archive" ? "archive" : folder },
          });
        else
          await api("/mail/messages/mark", {
            method: "POST",
            body:
              kind === "read" || kind === "unread"
                ? { ids: chunk, read: kind === "read" }
                : { ids: chunk, flagged: kind === "flag" },
          });
      }
    } catch (e) {
      if (removes)
        setRemoved((s) => {
          const n = new Set(s);
          for (const id of ids) n.delete(id);
          return n;
        });
      setRemoveErr(
        `Couldn't ${LABELS[kind]} ${ids.length === 1 ? "that message" : `${ids.length} messages`}: ${(e as Error).message}`,
      );
    } finally {
      setBulkBusy(false);
      refresh();
      if (selected != null) qc.invalidateQueries({ queryKey: ["thread", selected] });
    }
  };
  const removeMessage = (
    id: number,
    kind: RemoveKind,
    opts?: { blockSender?: boolean; folder?: number },
  ) => act([id], kind, opts?.folder, opts);
  const checkedIds = rows.filter((r) => checked.has(r.id)).map((r) => r.id);

  /** Click a checkbox (or Ctrl/⌘-click a row); with Shift, select everything up to the last one. */
  const toggleCheck = (id: number, shift: boolean) => {
    setChecked((prev) => {
      const next = new Set(prev);
      const on = !prev.has(id);
      const a = anchor == null ? -1 : rows.findIndex((r) => r.id === anchor);
      const b = rows.findIndex((r) => r.id === id);
      if (shift && a >= 0 && b >= 0) {
        for (let i = Math.min(a, b); i <= Math.max(a, b); i++) {
          const rid = (rows[i] as MessageSummary).id;
          on ? next.add(rid) : next.delete(rid);
        }
      } else if (on) next.add(id);
      else next.delete(id);
      return next;
    });
    setAnchor(id);
  };
  const allChecked = rows.length > 0 && checkedIds.length === rows.length;
  const someChecked = checkedIds.length > 0 && !allChecked;
  const selectAllRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = someChecked;
  }, [someChecked]);

  // Folders the checked messages can move to: by id within one account, by name across several.
  const moveTargets = useMemo(() => {
    const accountIds = [...new Set(rows.filter((r) => checked.has(r.id)).map((r) => r.accountId))];
    if (!accountIds.length) return [];
    const usable = (f: MailFolder) => f.role !== "all" && f.role !== "drafts";
    const label = (f: MailFolder) => (f.role ? (ROLE_LABEL[f.role] ?? f.path) : f.path);
    if (accountIds.length === 1)
      return (byAccountRef.current.get(accountIds[0] as string) ?? [])
        .filter(usable)
        .map((f) => ({ value: String(f.id), label: label(f) }));
    const lists = accountIds.map((id) => (byAccountRef.current.get(id) ?? []).filter(usable));
    const keyOf = (f: MailFolder) => f.role ?? f.path.toLowerCase();
    const first = lists[0] ?? [];
    return first
      .filter((f) => lists.every((l) => l.some((g) => keyOf(g) === keyOf(f))))
      .map((f) => ({ value: `name:${keyOf(f)}`, label: label(f) }));
  }, [rows, checked]);

  // Keyboard: Delete/Backspace deletes the open message, J/K move down/up the list, C writes,
  // E expands the open message across the page (and back).
  const keyState = useRef({
    selected,
    rows,
    removeMessage,
    checkedIds,
    act,
    toggleCheck,
    toggleWide,
  });
  keyState.current = { selected, rows, removeMessage, checkedIds, act, toggleCheck, toggleWide };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']"))
        return;
      if (document.querySelector("[role='dialog'], dialog[open]")) return; // a dialog has the keyboard
      if (e.key === "c") {
        e.preventDefault();
        setComposing(emptyDraft);
        return;
      }
      const k = keyState.current;
      const { selected: sel, rows: list, removeMessage: remove } = k;
      if ((e.key === "Delete" || e.key === "Backspace") && k.checkedIds.length) {
        e.preventDefault();
        void k.act(k.checkedIds, "trash");
      } else if ((e.key === "Delete" || e.key === "Backspace") && sel != null) {
        e.preventDefault();
        void remove(sel, "trash");
      } else if (e.key === "e" && sel != null) {
        e.preventDefault();
        k.toggleWide();
      } else if (e.key === "x" && sel != null) {
        e.preventDefault();
        k.toggleCheck(sel, false);
      } else if (e.key === "Escape" && k.checkedIds.length) {
        e.preventDefault();
        setChecked(new Set());
      } else if (e.key === "j" || e.key === "k") {
        const i = sel == null ? -1 : list.findIndex((r) => r.id === sel);
        const target = e.key === "j" ? list[i + 1] : list[Math.max(0, i - 1)];
        if (target) {
          e.preventDefault();
          setSelected(target.id);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    if (selected != null)
      document.getElementById(`msg-${selected}`)?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  // Opening an unread message marks it read once it has been open for a moment (so skimming
  // past with J/K doesn't). The row stays in an "Unread only" list until the list refreshes.
  const openState = useRef({ rows, patchRows });
  openState.current = { rows, patchRows };
  useEffect(() => {
    if (selected == null) return;
    const row = openState.current.rows.find((r) => r.id === selected);
    if (!row?.unread) return;
    const t = setTimeout(async () => {
      openState.current.patchRows([selected], { unread: false });
      try {
        await api("/mail/messages/mark", { method: "POST", body: { ids: [selected], read: true } });
      } catch {
        // e.g. no permission to change flags: the next refresh shows the real state
      }
      qc.invalidateQueries({ queryKey: ["mail-folders"] });
      qc.invalidateQueries({ queryKey: ["thread", selected] });
    }, 700);
    return () => clearTimeout(t);
  }, [selected, qc]);

  // Folder list: each account folds away. With many accounts, start folded except the open one.
  const [expanded, setExpanded] = useState<Set<string> | null>(() => {
    try {
      const v = localStorage.getItem("cloud-mail-mcp.expanded");
      return v ? new Set(JSON.parse(v) as string[]) : null;
    } catch {
      return null;
    }
  });
  const accountList = accountsQ.data?.accounts ?? [];
  const isOpen = (id: string) =>
    expanded ? expanded.has(id) : accountList.length <= 3 || view.accountId === id;
  const saveExpanded = (next: Set<string>) => {
    setExpanded(next);
    try {
      localStorage.setItem("cloud-mail-mcp.expanded", JSON.stringify([...next]));
    } catch {
      // storage unavailable: remember for this visit only
    }
  };
  const toggleAccount = (id: string) => {
    const next = new Set(accountList.filter((a) => isOpen(a.id)).map((a) => a.id));
    next.has(id) ? next.delete(id) : next.add(id);
    saveExpanded(next);
  };
  const allOpen = accountList.length > 0 && accountList.every((a) => isOpen(a.id));

  const byAccount = useMemo(() => {
    const m = new Map<string, MailFolder[]>();
    for (const f of foldersQ.data?.folders ?? [])
      m.set(f.accountId, [...(m.get(f.accountId) ?? []), f]);
    for (const list of m.values()) {
      list.sort((a, b) => {
        const ra = a.role ? ROLE_ORDER.indexOf(a.role) : 99;
        const rb = b.role ? ROLE_ORDER.indexOf(b.role) : 99;
        return ra - rb || a.path.localeCompare(b.path);
      });
    }
    return m;
  }, [foldersQ.data]);
  byAccountRef.current = byAccount;
  const totalUnread = (foldersQ.data?.folders ?? [])
    .filter((f) => f.role === "inbox")
    .reduce((n, f) => n + f.unreadCount, 0);

  // Phones: the folders slide in over the messages.
  const [showFolders, setShowFolders] = useState(false);
  const pick = (v: View) => {
    setShowFolders(false);
    setChecked(new Set());
    setAnchor(null);
    setRemoved(new Set());
    setRemoveErr(null);
    setView(v);
    setQuery("");
    setSearch("");
    setSelected(null);
  };

  // Folder management: rename in place, delete with a dialog, drop messages onto a folder.
  const [renaming, setRenaming] = useState<number | null>(null);
  const [deleting, setDeleting] = useState<MailFolder | null>(null);
  const dragged = useRef<{ ids: number[]; accountIds: Set<string> } | null>(null);
  const [dropTarget, setDropTarget] = useState<number | null>(null);
  const folderLabel = (f: MailFolder) => (f.role ? (ROLE_LABEL[f.role] ?? f.path) : f.path);
  const onFoldersChanged = () => {
    setRenaming(null);
    setDeleting(null);
    refresh();
  };

  const navItem = (active: boolean) =>
    `flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left text-sm ${
      active
        ? "bg-blue-50 font-medium text-blue-700 dark:bg-blue-950/50 dark:text-blue-300"
        : "text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
    }`;

  if (accountsQ.data && accountsQ.data.accounts.length === 0) {
    return (
      <Alert tone="info" title="No accounts yet">
        Add an account under Accounts to start browsing mail.
      </Alert>
    );
  }

  return (
    <div className="flex h-full md:min-h-[600px]">
      {/* Folders */}
      {showFolders && (
        <button
          type="button"
          aria-label="Close folders"
          onClick={() => setShowFolders(false)}
          className="fixed inset-0 z-40 bg-black/30 md:hidden"
        />
      )}
      <nav
        aria-label="Mailboxes"
        className={`shrink-0 overflow-y-auto border-r border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900 ${
          showFolders
            ? "fixed inset-y-0 left-0 z-50 w-72 pt-[calc(0.75rem+env(safe-area-inset-top))] pb-[calc(0.75rem+env(safe-area-inset-bottom))] md:static md:z-auto md:w-60 md:p-3"
            : "hidden w-60"
        } ${readingWide ? "md:hidden" : "md:block"}`}
      >
        <button
          type="button"
          className={navItem(!view.accountId && view.folder === "inbox" && !query)}
          onClick={() => pick({ folder: "inbox", label: "All inboxes" })}
        >
          All inboxes
          {totalUnread > 0 && (
            <span className="text-xs tabular-nums">{totalUnread.toLocaleString()}</span>
          )}
        </button>
        {accountList.length > 1 && (
          <div className="mt-3 flex justify-end px-1">
            <button
              type="button"
              onClick={() => saveExpanded(new Set(allOpen ? [] : accountList.map((a) => a.id)))}
              className="text-xs text-zinc-500 hover:text-zinc-800 hover:underline dark:hover:text-zinc-200"
            >
              {allOpen ? "Collapse all" : "Expand all"}
            </button>
          </div>
        )}
        {accountList.map((a) => {
          const open = isOpen(a.id);
          const folders = byAccount.get(a.id) ?? [];
          const unread = folders
            .filter((f) => f.role === "inbox")
            .reduce((n, f) => n + f.unreadCount, 0);
          return (
            <div key={a.id} className="mt-2">
              <button
                type="button"
                onClick={() => toggleAccount(a.id)}
                aria-expanded={open}
                aria-controls={`folders-${a.id}`}
                title={a.address}
                className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs font-semibold uppercase tracking-wide text-zinc-500 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
              >
                <svg
                  viewBox="0 0 20 20"
                  fill="currentColor"
                  aria-hidden="true"
                  className={`size-3.5 shrink-0 transition-transform ${open ? "rotate-90" : ""}`}
                >
                  <path d="M7.2 4.2a.75.75 0 0 1 1.06 0l5.25 5.25a.75.75 0 0 1 0 1.06L8.26 15.8a.75.75 0 1 1-1.06-1.06L11.94 10 7.2 5.26a.75.75 0 0 1 0-1.06Z" />
                </svg>
                <span className="min-w-0 flex-1 truncate">
                  {a.displayName ?? a.address}
                  {a.label && (
                    <span className="ml-1.5 font-normal normal-case tracking-normal text-zinc-400 dark:text-zinc-500">
                      {a.label}
                    </span>
                  )}
                </span>
                {!open && unread > 0 && (
                  <span className="text-xs font-normal normal-case tabular-nums text-blue-600 dark:text-blue-400">
                    {unread.toLocaleString()}
                  </span>
                )}
              </button>
              {open && (
                <div id={`folders-${a.id}`} className="mt-0.5">
                  {folders.map((f) =>
                    renaming === f.id ? (
                      <RenameFolder
                        key={f.id}
                        folder={f}
                        onDone={onFoldersChanged}
                        onCancel={() => setRenaming(null)}
                      />
                    ) : (
                      <div key={f.id} className="group relative">
                        <button
                          type="button"
                          onDragOver={(e) => {
                            const d = dragged.current;
                            if (!d || d.accountIds.size !== 1 || !d.accountIds.has(a.id)) return;
                            e.preventDefault();
                            setDropTarget(f.id);
                          }}
                          onDragLeave={() => setDropTarget((t) => (t === f.id ? null : t))}
                          onDrop={(e) => {
                            e.preventDefault();
                            setDropTarget(null);
                            const d = dragged.current;
                            dragged.current = null;
                            if (d) void act(d.ids, f.role === "trash" ? "trash" : "move", f.id);
                          }}
                          className={`${navItem(
                            view.accountId === a.id && view.folder === String(f.id) && !query,
                          )} ${dropTarget === f.id ? "ring-2 ring-blue-500" : ""} ${f.role ? "" : "pr-8"}`}
                          onClick={() =>
                            pick({
                              accountId: a.id,
                              folder: String(f.id),
                              label: `${accountName(a)} · ${f.role ? ROLE_LABEL[f.role] : f.path}`,
                            })
                          }
                        >
                          <span className="truncate pl-4">
                            {f.role ? ROLE_LABEL[f.role] : f.path}
                          </span>
                          {f.unreadCount > 0 && f.role !== "trash" && f.role !== "spam" && (
                            <span className="text-xs tabular-nums">
                              {f.unreadCount.toLocaleString()}
                            </span>
                          )}
                        </button>
                        {!f.role && (
                          <details className="absolute right-0.5 top-1/2 -translate-y-1/2">
                            <summary
                              aria-label={`Folder options for ${f.path}`}
                              className="flex size-6 cursor-pointer list-none items-center justify-center rounded text-zinc-400 opacity-0 hover:bg-zinc-200 hover:text-zinc-700 focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 dark:hover:bg-zinc-700 dark:hover:text-zinc-200"
                            >
                              ⋯
                            </summary>
                            <div className="absolute right-0 z-20 mt-1 w-36 rounded-md border border-zinc-200 bg-white p-1 text-sm shadow-lg dark:border-zinc-700 dark:bg-zinc-900">
                              <button
                                type="button"
                                onClick={(e) => {
                                  (e.currentTarget.closest("details") as HTMLDetailsElement).open =
                                    false;
                                  setRenaming(f.id);
                                }}
                                className="block w-full rounded px-2.5 py-1.5 text-left hover:bg-zinc-100 dark:hover:bg-zinc-800"
                              >
                                Rename
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  (e.currentTarget.closest("details") as HTMLDetailsElement).open =
                                    false;
                                  setDeleting(f);
                                }}
                                className="block w-full rounded px-2.5 py-1.5 text-left text-red-700 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
                              >
                                Delete…
                              </button>
                            </div>
                          </details>
                        )}
                      </div>
                    ),
                  )}
                  <NewFolder accountId={a.id} onDone={onFoldersChanged} />
                </div>
              )}
            </div>
          );
        })}
      </nav>
      {deleting && (
        <DeleteFolderDialog
          folder={deleting}
          others={(byAccount.get(deleting.accountId) ?? [])
            .filter((o) => o.id !== deleting.id)
            .map((o) => ({ id: o.id, label: folderLabel(o), role: o.role }))}
          onClose={() => setDeleting(null)}
          onDone={() => {
            if (view.folder === String(deleting.id))
              pick({ folder: "inbox", label: "All inboxes" });
            onFoldersChanged();
          }}
        />
      )}

      {composing && (
        <ComposeDialog
          accounts={accountsQ.data?.accounts ?? []}
          initial={composing}
          defaultAccountId={view.accountId}
          onClose={() => setComposing(null)}
          onSent={(note) => finishCompose(note, composing.saved?.id)}
          onSaved={(note) => finishCompose(note, composing.saved?.id)}
        />
      )}

      {/* List */}
      <section
        className={`flex w-full flex-col border-r border-zinc-200 lg:w-80 lg:shrink-0 xl:w-96 dark:border-zinc-800 ${selected ? (readingWide ? "hidden" : "hidden lg:flex") : "flex"}`}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setQuery(search.trim());
            setSelected(null);
            setChecked(new Set());
          }}
          className="border-b border-zinc-200 p-3 dark:border-zinc-800"
        >
          {/* Phones: the folder's name as a big title, with the folders and new-message
              buttons on either side; search and the filters go underneath. */}
          <div className="mb-2.5 flex items-center gap-2 md:hidden">
            <button
              type="button"
              onClick={() => setShowFolders(true)}
              aria-label="Folders"
              aria-expanded={showFolders}
              className="-ml-1 flex size-11 shrink-0 items-center justify-center rounded-full text-zinc-700 active:bg-zinc-200 dark:text-zinc-200 dark:active:bg-zinc-800"
            >
              <svg
                viewBox="0 0 20 20"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                aria-hidden="true"
                className="size-6"
              >
                <path d="M3 5.5h14M3 10h14M3 14.5h14" />
              </svg>
            </button>
            <h1 className="min-w-0 flex-1 truncate text-2xl font-bold text-zinc-900 dark:text-zinc-50">
              {query ? "Search" : view.label.split(" · ").at(-1)}
              {!query && view.label.includes(" · ") && (
                <span className="block truncate text-sm font-normal text-zinc-500">
                  {view.label.split(" · ")[0]}
                </span>
              )}
            </h1>
            <button
              type="button"
              onClick={() => setComposing(emptyDraft)}
              aria-label="New message"
              className="flex size-11 shrink-0 items-center justify-center rounded-full bg-blue-600 text-white active:bg-blue-700"
            >
              <svg
                viewBox="0 0 20 20"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                className="size-5"
              >
                <path d="M13.5 3.5l3 3L7 16H4v-3zM11.5 5.5l3 3" />
              </svg>
            </button>
          </div>
          <div className="flex gap-2">
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search: invoice from:dana has:attachment"
              aria-label="Search mail"
              className="min-w-0 flex-1 rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm max-md:rounded-lg max-md:py-2.5 dark:border-zinc-700 dark:bg-zinc-900"
            />
            <div className="hidden shrink-0 md:block">
              <Button
                type="button"
                className="h-full px-3"
                onClick={() => setComposing(emptyDraft)}
                title="New message (c)"
              >
                New
              </Button>
            </div>
          </div>
          {sentNote && (
            <p role="status" className="mt-2 text-xs text-green-700 dark:text-green-400">
              {sentNote}
            </p>
          )}
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 max-md:mt-2.5 max-md:justify-start md:flex-nowrap">
            <p
              className={`w-full min-w-0 truncate text-sm font-medium text-zinc-700 md:block md:w-auto md:text-xs md:font-normal md:text-zinc-500 dark:text-zinc-300 ${query ? "" : "max-md:hidden"}`}
            >
              {query
                ? `Results for “${query}”${view.accountId ? ` in ${view.label.split(" · ")[0]}` : ""}`
                : view.label}
            </p>
            {showTags && (
              <select
                aria-label="Show only one kind of mail"
                value={tag}
                onChange={(e) => {
                  setTag(e.target.value);
                  setSelected(null);
                  setChecked(new Set());
                }}
                className={`max-w-[9rem] shrink-0 rounded border px-1 py-0.5 text-xs max-md:max-w-[11rem] max-md:rounded-full max-md:px-3 max-md:py-1.5 ${
                  tag
                    ? "border-blue-600 bg-blue-50 font-medium text-blue-700 dark:bg-blue-950/50 dark:text-blue-300"
                    : "border-zinc-300 bg-white text-zinc-700 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
                }`}
              >
                <option value="">All kinds</option>
                {tagList.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                    {t.inbox ? ` (${t.inbox})` : ""}
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              onClick={toggleUnread}
              aria-pressed={unreadOnly}
              className={`shrink-0 rounded border px-1.5 py-0.5 text-xs max-md:rounded-full max-md:px-3.5 max-md:py-1.5 ${
                unreadOnly
                  ? "border-blue-600 bg-blue-50 font-medium text-blue-700 dark:bg-blue-950/50 dark:text-blue-300"
                  : "border-zinc-300 text-zinc-600 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800"
              }`}
            >
              Unread only
            </button>
            <label className="flex shrink-0 items-center gap-1 text-xs text-zinc-500">
              <span className="sr-only sm:not-sr-only">Sort</span>
              <select
                value={sort}
                onChange={(e) => changeSort(e.target.value)}
                className="rounded border border-zinc-300 bg-white px-1.5 py-0.5 text-xs text-zinc-700 max-md:rounded-full max-md:px-3 max-md:py-1.5 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
              >
                <option value="date:desc">Newest first</option>
                <option value="date:asc">Oldest first</option>
                <option value="from:asc">Sender A→Z</option>
                <option value="from:desc">Sender Z→A</option>
                <option value="subject:asc">Subject A→Z</option>
                <option value="subject:desc">Subject Z→A</option>
              </select>
            </label>
          </div>
        </form>
        {rows.length > 0 && (
          <div
            role="toolbar"
            aria-label="Selected messages"
            className={`${checkedIds.length ? "flex" : "hidden md:flex"} flex-wrap items-center gap-x-1 gap-y-1.5 border-b border-zinc-200 px-3 py-2 text-xs max-md:gap-y-2 dark:border-zinc-800`}
          >
            <label className="mr-1 flex items-center gap-2 text-zinc-600 dark:text-zinc-400">
              <input
                ref={selectAllRef}
                type="checkbox"
                checked={allChecked}
                onChange={() => setChecked(allChecked ? new Set() : new Set(rows.map((r) => r.id)))}
                className="size-4 accent-blue-600"
              />
              {checkedIds.length ? `${checkedIds.length} selected` : "Select all"}
            </label>
            {checkedIds.length > 0 && (
              <>
                {(
                  [
                    ["read", "Read"],
                    ["unread", "Unread"],
                    ["flag", "Flag"],
                    ["unflag", "Unflag"],
                    ["archive", "Archive"],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    disabled={bulkBusy}
                    onClick={() => void act(checkedIds, k)}
                    className="rounded border border-zinc-300 px-1.5 py-0.5 max-md:px-2.5 max-md:py-1.5 text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                  >
                    {label}
                  </button>
                ))}
                <button
                  type="button"
                  disabled={bulkBusy}
                  onClick={() => void act(checkedIds, inSpam ? "notspam" : "spam")}
                  className="rounded border border-zinc-300 px-1.5 py-0.5 max-md:px-2.5 max-md:py-1.5 text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                >
                  {inSpam ? "Not spam" : "Spam"}
                </button>
                {tagList.length > 0 && (
                  <select
                    aria-label="Tag selected messages"
                    value=""
                    disabled={bulkBusy}
                    onChange={async (e) => {
                      const v = e.target.value;
                      if (!v) return;
                      const ids = checkedIds;
                      patchRows(ids, { tags: v === "-" ? [] : [v] });
                      try {
                        await api("/mail/messages/tags", {
                          method: "POST",
                          body: { ids, tags: v === "-" ? [] : [v] },
                        });
                      } catch (err) {
                        setRemoveErr(`Couldn't tag those messages: ${(err as Error).message}`);
                      }
                      refresh();
                    }}
                    className="rounded border border-zinc-300 bg-white px-1 py-0.5 text-zinc-700 max-md:px-2 max-md:py-1.5 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
                  >
                    <option value="">Tag as…</option>
                    {tagList.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                    <option value="-">No tag</option>
                  </select>
                )}
                {moveTargets.length > 0 && (
                  <select
                    aria-label="Move selected to folder"
                    value=""
                    disabled={bulkBusy}
                    onChange={(e) => {
                      const v = e.target.value;
                      if (!v) return;
                      void act(checkedIds, "move", v.startsWith("name:") ? v.slice(5) : Number(v));
                    }}
                    className="rounded border border-zinc-300 bg-white px-1 py-0.5 text-zinc-700 max-md:px-2 max-md:py-1.5 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
                  >
                    <option value="">Move to…</option>
                    {moveTargets.map((t) => (
                      <option key={t.value} value={t.value}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  disabled={bulkBusy}
                  onClick={() => void act(checkedIds, "trash")}
                  className="rounded border border-red-300 px-1.5 py-0.5 max-md:px-2.5 max-md:py-1.5 text-red-700 hover:bg-red-50 disabled:opacity-50 dark:border-red-900 dark:text-red-400 dark:hover:bg-red-950/40"
                >
                  {inTrash ? "Delete forever" : "Delete"}
                </button>
                <button
                  type="button"
                  onClick={() => setChecked(new Set())}
                  className="ml-auto text-zinc-500 hover:text-zinc-800 hover:underline dark:hover:text-zinc-200"
                >
                  Clear
                </button>
              </>
            )}
          </div>
        )}
        {removeErr && (
          <div className="border-b border-zinc-200 p-3 dark:border-zinc-800">
            <Alert tone="error" title={removeErr} />
          </div>
        )}
        <div className="flex-1 overflow-y-auto">
          {list.isLoading ? (
            <Spinner />
          ) : list.error ? (
            <div className="p-3">
              <Alert tone="error" title="Couldn't load messages">
                {(list.error as Error).message}
              </Alert>
            </div>
          ) : rows.length === 0 ? (
            <p className="p-6 text-center text-sm text-zinc-500">
              {query
                ? "No matches."
                : tag
                  ? `Nothing tagged ${tagName(tag)} here.`
                  : unreadOnly
                    ? "No unread messages here."
                    : "No messages here yet. New accounts fill in as they sync."}
            </p>
          ) : (
            <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
              {rows.map((m) => (
                <li
                  key={m.id}
                  id={`msg-${m.id}`}
                  draggable
                  onDragStart={(e) => {
                    // Drag the selection if this row is part of it, otherwise just this message.
                    const ids = checked.has(m.id) ? checkedIds : [m.id];
                    const accountIds = new Set(
                      rows.filter((r) => ids.includes(r.id)).map((r) => r.accountId),
                    );
                    dragged.current = { ids, accountIds };
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", `${ids.length} message(s)`);
                  }}
                  onDragEnd={() => {
                    dragged.current = null;
                    setDropTarget(null);
                  }}
                  className={`flex items-start ${
                    selected === m.id
                      ? "bg-blue-50 dark:bg-blue-950/40"
                      : checked.has(m.id)
                        ? "bg-amber-50/70 dark:bg-amber-950/20"
                        : "hover:bg-zinc-50 dark:hover:bg-zinc-800/50"
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={checked.has(m.id)}
                    onChange={() => {}}
                    onClick={(e) => toggleCheck(m.id, e.shiftKey)}
                    aria-label={`Select: ${m.subject || "(no subject)"}`}
                    className="ml-3 mt-3.5 size-4 shrink-0 cursor-pointer accent-blue-600"
                  />
                  <button
                    type="button"
                    onClick={(e) => {
                      // Ctrl/⌘-click toggles selection, Shift-click selects a range; plain click opens.
                      if (e.metaKey || e.ctrlKey || e.shiftKey) {
                        e.preventDefault();
                        window.getSelection()?.removeAllRanges();
                        toggleCheck(m.id, e.shiftKey);
                      } else setSelected(m.id);
                    }}
                    aria-pressed={selected === m.id}
                    className="block min-w-0 flex-1 py-3 pl-2.5 pr-4 text-left"
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <span
                        className={`truncate text-sm ${m.unread ? "font-semibold text-zinc-900 dark:text-zinc-50" : "text-zinc-700 dark:text-zinc-300"}`}
                      >
                        {m.unread && (
                          <>
                            <span
                              className="mr-1.5 inline-block size-2 rounded-full bg-blue-600"
                              aria-hidden="true"
                            />
                            <span className="sr-only">Unread: </span>
                          </>
                        )}
                        {(sortField === "from" ? m.from?.email : addr(m.from)) ||
                          "(unknown sender)"}
                      </span>
                      <span className="flex shrink-0 items-baseline gap-1.5">
                        {m.tags[0] && (
                          <span
                            className={`rounded px-1.5 py-px text-[10px] pointer-coarse:text-xs font-medium ${
                              m.tags[0] === "spam"
                                ? "bg-red-50 text-red-700 dark:bg-red-950/50 dark:text-red-300"
                                : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
                            }`}
                          >
                            {tagName(m.tags[0])}
                          </span>
                        )}
                        <time className="text-xs text-zinc-500" dateTime={m.date}>
                          {shortDate(m.date)}
                        </time>
                      </span>
                    </div>
                    <p
                      className={`truncate text-sm ${m.unread ? "font-medium text-zinc-900 dark:text-zinc-100" : "text-zinc-600 dark:text-zinc-400"}`}
                    >
                      {m.flagged && (
                        <>
                          <span aria-hidden="true">⚑ </span>
                          <span className="sr-only">Flagged: </span>
                        </>
                      )}
                      {m.subject || "(no subject)"}
                      {m.hasAttachments && (
                        <>
                          <span aria-hidden="true"> 📎</span>
                          <span className="sr-only"> (has attachments)</span>
                        </>
                      )}
                    </p>
                    <p className="truncate text-xs text-zinc-500">{m.snippet ?? ""}</p>
                    {!view.accountId && (accountsQ.data?.accounts.length ?? 0) > 1 && (
                      <p className="mt-0.5 truncate text-[11px] pointer-coarse:text-xs text-zinc-400">
                        {m.account}
                        {m.accountLabel && ` · ${m.accountLabel}`}
                      </p>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {list.hasNextPage && (
            <div className="p-3 text-center">
              <Button
                variant="ghost"
                busy={list.isFetchingNextPage}
                onClick={() => list.fetchNextPage()}
              >
                Load more
              </Button>
            </div>
          )}
        </div>
      </section>

      {/* Reader */}
      <section
        className={`min-w-0 flex-1 overflow-y-auto bg-zinc-50 p-4 sm:p-6 dark:bg-zinc-950 ${selected ? "block" : "hidden lg:block"}`}
      >
        {selected ? (
          <Reader
            id={selected}
            onClose={() => setSelected(null)}
            onEditDraft={(m) => setComposing(savedDraft(m))}
            wide={wide}
            onToggleWide={toggleWide}
            onChanged={refresh}
            onRemove={(kind, opts) => void removeMessage(selected, kind, opts)}
            tags={tagList}
            foldersOf={(id) => byAccount.get(id) ?? []}
          />
        ) : (
          <div className="mt-20 text-center text-sm text-zinc-500">
            <p>Select a message to read it.</p>
            <p className="mx-auto mt-2 max-w-sm text-xs text-zinc-400">
              Shortcuts: <kbd className="font-sans">J</kbd> / <kbd className="font-sans">K</kbd>{" "}
              next and previous · <kbd className="font-sans">Delete</kbd> deletes (the selected
              messages, or the open one) · <kbd className="font-sans">X</kbd> selects the open
              message · <kbd className="font-sans">E</kbd> expands the open message ·{" "}
              <kbd className="font-sans">Esc</kbd> clears the selection · Shift-click selects a
              range, Ctrl/⌘-click adds one
            </p>
          </div>
        )}
      </section>
    </div>
  );
}
