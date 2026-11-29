import { type FormEvent, useState } from "react";
import { type AccountSummary, accountName, api } from "../lib/api";
import { Alert, Button } from "./ui";

export interface ComposeDraft {
  to: string;
  cc: string;
  subject: string;
  body: string;
}
export const emptyDraft: ComposeDraft = { to: "", cc: "", subject: "", body: "" };

/** A mailto: link (RFC 6068) as a draft: mailto:a@b.com?cc=…&subject=…&body=… */
export function parseMailto(link: string): ComposeDraft {
  const draft = { ...emptyDraft };
  if (!/^mailto:/i.test(link)) return draft;
  const raw = link.slice(7);
  const q = raw.indexOf("?");
  const dec = (s: string) => {
    try {
      return decodeURIComponent(s.replace(/\+/g, "%20"));
    } catch {
      return s;
    }
  };
  draft.to = dec(q < 0 ? raw : raw.slice(0, q));
  if (q >= 0)
    for (const part of raw.slice(q + 1).split("&")) {
      const [k = "", v = ""] = part.split("=");
      const value = dec(v);
      switch (k.toLowerCase()) {
        case "to":
          draft.to = draft.to ? `${draft.to}, ${value}` : value;
          break;
        case "cc":
          draft.cc = value;
          break;
        case "subject":
          draft.subject = value;
          break;
        case "body":
          draft.body = value;
          break;
      }
    }
  return draft;
}

const list = (s: string) =>
  s
    .split(/[,;]/)
    .map((x) => x.trim())
    .filter(Boolean);

const field =
  "w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100";

/** Write and send a new message from one of the mailboxes. */
export function ComposeDialog({
  accounts,
  initial = emptyDraft,
  defaultAccountId,
  onClose,
  onSent,
}: {
  accounts: AccountSummary[];
  initial?: ComposeDraft;
  defaultAccountId?: string;
  onClose: () => void;
  onSent: (note: string) => void;
}) {
  const usable = accounts.filter((a) => a.status !== "disabled");
  const [picked, setPicked] = useState(defaultAccountId ?? "");
  // The mailbox list may still be loading when the dialog opens (a mailto: link at start-up).
  const accountId = usable.some((a) => a.id === picked) ? picked : (usable[0]?.id ?? "");
  const [d, setD] = useState<ComposeDraft>(initial);
  const [showCc, setShowCc] = useState(!!initial.cc);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const set = (k: keyof ComposeDraft) => (e: { target: { value: string } }) =>
    setD((x) => ({ ...x, [k]: e.target.value }));

  const send = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ status: string; note?: string }>("/mail/send", {
        method: "POST",
        body: {
          accountId,
          to: list(d.to),
          ...(list(d.cc).length ? { cc: list(d.cc) } : {}),
          subject: d.subject,
          text: d.body,
        },
      });
      onSent(r.status === "sent" ? "Sent." : (r.note ?? "Waiting for approval."));
    } catch (e2) {
      setErr((e2 as Error).message);
      setBusy(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="compose-title"
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/30 p-0 sm:items-center sm:p-4"
      onKeyDown={(e) => e.key === "Escape" && !busy && onClose()}
    >
      <form
        onSubmit={send}
        className="flex max-h-full w-full max-w-2xl flex-col rounded-t-lg border border-zinc-200 bg-white shadow-xl sm:rounded-lg dark:border-zinc-700 dark:bg-zinc-900"
      >
        <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
          <h2
            id="compose-title"
            className="text-base font-semibold text-zinc-900 dark:text-zinc-50"
          >
            New message
          </h2>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            aria-label="Close"
            className="rounded px-2 text-lg leading-none text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            ×
          </button>
        </div>
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-4 py-3">
          {usable.length === 0 ? (
            <Alert tone="warning" title="Add a mailbox first to send mail." />
          ) : (
            <label className="flex items-center gap-2 text-sm text-zinc-600 dark:text-zinc-400">
              <span className="w-14 shrink-0">From</span>
              <select
                value={accountId}
                onChange={(e) => setPicked(e.target.value)}
                className={field}
              >
                {usable.map((a) => (
                  <option key={a.id} value={a.id}>
                    {accountName(a)}
                    {a.displayName ? ` <${a.address}>` : ""}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="flex items-center gap-2 text-sm text-zinc-600 dark:text-zinc-400">
            <span className="w-14 shrink-0">To</span>
            <input
              // biome-ignore lint/a11y/noAutofocus: the dialog was opened to write a message
              autoFocus={!initial.to}
              value={d.to}
              onChange={set("to")}
              placeholder="name@example.com, …"
              className={field}
              required
            />
            {!showCc && (
              <button
                type="button"
                onClick={() => setShowCc(true)}
                className="shrink-0 text-xs text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200"
              >
                Cc
              </button>
            )}
          </label>
          {showCc && (
            <label className="flex items-center gap-2 text-sm text-zinc-600 dark:text-zinc-400">
              <span className="w-14 shrink-0">Cc</span>
              <input value={d.cc} onChange={set("cc")} className={field} />
            </label>
          )}
          <label className="flex items-center gap-2 text-sm text-zinc-600 dark:text-zinc-400">
            <span className="w-14 shrink-0">Subject</span>
            <input value={d.subject} onChange={set("subject")} className={field} />
          </label>
          <textarea
            // biome-ignore lint/a11y/noAutofocus: To is already filled in (a mailto: link)
            autoFocus={!!initial.to}
            aria-label="Message"
            value={d.body}
            onChange={set("body")}
            rows={12}
            className={`${field} min-h-48 resize-y`}
          />
          {err && <Alert tone="error" title={err} />}
        </div>
        <div className="flex justify-end gap-2 border-t border-zinc-200 px-4 py-3 dark:border-zinc-800">
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" busy={busy} disabled={!accountId || !d.to.trim()}>
            Send
          </Button>
        </div>
      </form>
    </div>
  );
}
