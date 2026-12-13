import { type FormEvent, useState } from "react";
import {
  type AccountSummary,
  accountName,
  api,
  type EmailAddress,
  type MessageDetail,
} from "../lib/api";
import { Alert, Button } from "./ui";

export interface ComposeDraft {
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  body: string;
  /** The saved draft being edited: it keeps its mailbox, files and place in the conversation. */
  saved?: {
    id: number;
    accountId: string;
    formatted: boolean;
    files: Array<{ id: number; name: string }>;
  };
}
export const emptyDraft: ComposeDraft = { to: "", cc: "", bcc: "", subject: "", body: "" };

/** Addresses as typed in To/Cc. Names with commas or quotes would split wrongly: address only. */
const typed = (people: EmailAddress[]) =>
  people
    .map((p) => (p.name && !/[,;"<>]/.test(p.name) ? `${p.name} <${p.email}>` : p.email))
    .join(", ");

/** A draft from the Drafts folder, to finish and send. */
export const savedDraft = (m: MessageDetail): ComposeDraft => ({
  to: typed(m.to),
  cc: typed(m.cc),
  bcc: typed(m.bcc),
  subject: m.subject ?? "",
  body: m.text ?? "",
  saved: {
    id: m.id,
    accountId: m.accountId,
    formatted: !!m.html,
    files: m.attachments
      .filter((a) => !a.inline)
      .map((a) => ({ id: a.id, name: a.filename ?? "attachment" })),
  },
});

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
        case "bcc":
          draft.bcc = value;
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

/** Write a new message, or finish a saved draft, and send it or keep it in Drafts. */
export function ComposeDialog({
  accounts,
  initial = emptyDraft,
  defaultAccountId,
  onClose,
  onSent,
  onSaved,
}: {
  accounts: AccountSummary[];
  initial?: ComposeDraft;
  defaultAccountId?: string;
  onClose: () => void;
  onSent: (note: string) => void;
  onSaved: (note: string) => void;
}) {
  const { saved } = initial;
  const usable = accounts.filter((a) => a.status !== "disabled");
  const [picked, setPicked] = useState(saved?.accountId ?? defaultAccountId ?? "");
  // The mailbox list may still be loading when the dialog opens (a mailto: link at start-up).
  const accountId =
    saved?.accountId ?? (usable.some((a) => a.id === picked) ? picked : (usable[0]?.id ?? ""));
  const [d, setD] = useState<ComposeDraft>(initial);
  const [files, setFiles] = useState(saved?.files ?? []);
  const [showCc, setShowCc] = useState(!!initial.cc || !!initial.bcc);
  const [busy, setBusy] = useState<"send" | "save" | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const textChanged = d.body !== initial.body;
  const set = (k: "to" | "cc" | "bcc" | "subject" | "body") => (e: { target: { value: string } }) =>
    setD((x) => ({ ...x, [k]: e.target.value }));

  const submit = async (how: "send" | "save") => {
    setBusy(how);
    setErr(null);
    const message = {
      to: list(d.to),
      ...(list(d.cc).length ? { cc: list(d.cc) } : {}),
      ...(list(d.bcc).length ? { bcc: list(d.bcc) } : {}),
      subject: d.subject,
    };
    // Unchanged text is left out, so a draft written with formatting elsewhere keeps it.
    const body = saved
      ? {
          ...message,
          ...(textChanged ? { text: d.body } : {}),
          attachments: files.map((f) => f.id),
        }
      : { accountId, ...message, text: d.body };
    try {
      if (how === "save") {
        await (saved
          ? api(`/mail/drafts/${saved.id}`, { method: "PUT", body })
          : api("/mail/drafts", { method: "POST", body }));
        onSaved("Saved in Drafts.");
        return;
      }
      const r = await api<{ status: string; note?: string }>(
        saved ? `/mail/drafts/${saved.id}/send` : "/mail/send",
        { method: "POST", body },
      );
      onSent(r.note ?? (r.status === "sent" ? "Sent." : "Waiting for approval."));
    } catch (e) {
      setErr((e as Error).message);
      setBusy(null);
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
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          void submit("send");
        }}
        className="flex max-h-full w-full max-w-2xl flex-col rounded-t-lg border border-zinc-200 bg-white shadow-xl sm:rounded-lg dark:border-zinc-700 dark:bg-zinc-900"
      >
        <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
          <h2
            id="compose-title"
            className="text-base font-semibold text-zinc-900 dark:text-zinc-50"
          >
            {saved ? "Edit draft" : "New message"}
          </h2>
          <button
            type="button"
            onClick={onClose}
            disabled={!!busy}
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
                disabled={!!saved}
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
                Cc/Bcc
              </button>
            )}
          </label>
          {showCc &&
            (["cc", "bcc"] as const).map((k) => (
              <label
                key={k}
                className="flex items-center gap-2 text-sm text-zinc-600 dark:text-zinc-400"
              >
                <span className="w-14 shrink-0">{k === "cc" ? "Cc" : "Bcc"}</span>
                <input value={d[k]} onChange={set(k)} className={field} />
              </label>
            ))}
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
          {saved?.formatted && (
            <p className="text-xs text-zinc-500">
              {textChanged
                ? "You changed the text, so this goes out as plain text, without the draft's formatting."
                : "This draft has formatting. It's kept as long as you don't change the text here."}
            </p>
          )}
          {files.length > 0 && (
            <ul className="flex flex-wrap gap-2" aria-label="Attachments">
              {files.map((f) => (
                <li
                  key={f.id}
                  className="inline-flex items-center gap-1.5 rounded-md border border-zinc-300 py-1 pr-1 pl-2.5 text-xs text-zinc-700 dark:border-zinc-700 dark:text-zinc-300"
                >
                  📎 {f.name}
                  <button
                    type="button"
                    aria-label={`Remove ${f.name}`}
                    onClick={() => setFiles((x) => x.filter((y) => y.id !== f.id))}
                    className="rounded px-1 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}
          {err && <Alert tone="error" title={err} />}
        </div>
        <div className="flex justify-end gap-2 border-t border-zinc-200 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] dark:border-zinc-800">
          <Button type="button" variant="ghost" onClick={onClose} disabled={!!busy}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="secondary"
            onClick={() => void submit("save")}
            busy={busy === "save"}
            disabled={!accountId || !!busy}
          >
            Save draft
          </Button>
          <Button
            type="submit"
            busy={busy === "send"}
            disabled={!accountId || !!busy || !(d.to + d.cc + d.bcc).trim()}
          >
            Send
          </Button>
        </div>
      </form>
    </div>
  );
}
