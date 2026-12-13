import { useEffect, useRef, useState } from "react";
import { Button } from "./ui";

/**
 * Questions and notices in the panel's own dialog. Not window.confirm/alert: the Mac app's web
 * view doesn't show those (confirm silently answers "no"), and in the Windows app they name the
 * app's internal address.
 */
interface Question {
  title: string;
  body?: string;
  /** The button that goes ahead. */
  action: string;
  danger?: boolean;
  /** A notice: one button, nothing to decide. */
  notice?: boolean;
}

type Open = Question & { answer: (yes: boolean) => void };
let show: ((q: Open) => void) | null = null;

/** Ask before doing something; true when the person goes ahead. */
export const ask = (q: Question) =>
  new Promise<boolean>((answer) => (show ? show({ ...q, answer }) : answer(false)));

/** Tell the person something went wrong. */
export const tell = (title: string, body?: string) =>
  ask({ title, body, action: "OK", notice: true });

/** Shows the questions; mounted once, at the root. */
export function AskHost() {
  const [q, setQ] = useState<Open | null>(null);
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    show = (next) =>
      setQ((old) => {
        old?.answer(false);
        return next;
      });
    return () => {
      show = null;
    };
  }, []);
  useEffect(() => {
    if (q && !ref.current?.open) ref.current?.showModal();
  }, [q]);
  if (!q) return null;
  const done = (yes: boolean) => {
    ref.current?.close();
    q.answer(yes);
    setQ(null);
  };
  return (
    <dialog
      ref={ref}
      aria-labelledby="ask-title"
      onCancel={(e) => {
        e.preventDefault();
        done(false);
      }}
      // The page's shortcuts (e, #, …) stay out of the dialog.
      onKeyDown={(e) => e.stopPropagation()}
      className="m-auto w-[calc(100%-2rem)] max-w-md rounded-lg border border-zinc-200 bg-white p-5 shadow-xl backdrop:bg-black/30 dark:border-zinc-700 dark:bg-zinc-900"
    >
      <h2 id="ask-title" className="text-base font-semibold text-zinc-900 dark:text-zinc-50">
        {q.title}
      </h2>
      {q.body && <p className="mt-2 text-sm text-zinc-700 dark:text-zinc-300">{q.body}</p>}
      <div className="mt-4 flex justify-end gap-2">
        {!q.notice && (
          <Button variant="secondary" onClick={() => done(false)}>
            Cancel
          </Button>
        )}
        <Button variant={q.danger ? "danger" : "primary"} onClick={() => done(true)}>
          {q.action}
        </Button>
      </div>
    </dialog>
  );
}
