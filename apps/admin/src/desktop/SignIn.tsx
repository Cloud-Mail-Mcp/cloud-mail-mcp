import { type FormEvent, useState } from "react";
import { Alert, Button, Card, Field, Input, Logo } from "../components/ui";
import { type DesktopSession, desktop } from "./bridge";

/** Turn what people type ("mail.example.com", "https://mail.example.com/admin/") into a base URL. */
export function normalizeServer(input: string): string | null {
  let v = input.trim();
  if (!v) return null;
  if (!/^https?:\/\//i.test(v)) v = `https://${v}`;
  try {
    const u = new URL(v);
    if (u.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname))
      return null; // tokens must not travel unencrypted
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * The desktop app's first screen (and after signing out): which Cloud Mail MCP server, then sign
 * in through the browser. The app never sees the password.
 */
export function DesktopSignIn({
  last,
  onSignedIn,
}: {
  last: string | null;
  onSignedIn: (s: DesktopSession) => void;
}) {
  const [server, setServer] = useState(last ?? "");
  const [waiting, setWaiting] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const url = normalizeServer(server);
    if (!url) {
      setErr("Enter your server's address, for example mail.example.com (https only).");
      return;
    }
    setErr(null);
    setWaiting(true);
    try {
      onSignedIn(await desktop.signIn(url));
    } catch (e2) {
      const msg = typeof e2 === "string" ? e2 : (e2 as Error).message;
      if (msg !== "cancelled") setErr(msg);
    } finally {
      setWaiting(false);
    }
  };

  return (
    <main className="flex min-h-screen items-start justify-center bg-zinc-50 px-4 py-16 dark:bg-zinc-950">
      <div className="w-full max-w-md">
        <div className="mb-6 flex items-center justify-center gap-2">
          <Logo size={32} />
          <span className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">
            Cloud Mail MCP
          </span>
        </div>
        <Card>
          {waiting ? (
            <div className="space-y-4">
              <h1 className="text-base font-semibold text-zinc-900 dark:text-zinc-50">
                Finish signing in in your browser
              </h1>
              <p className="text-sm text-zinc-600 dark:text-zinc-400">
                Your browser opened {new URL(normalizeServer(server) ?? "https://x").host}. Sign in
                there and choose <strong>Sign in</strong>; this window continues by itself.
              </p>
              <Button variant="secondary" onClick={() => void desktop.cancelSignIn()}>
                Cancel
              </Button>
            </div>
          ) : (
            <form onSubmit={submit} className="space-y-4">
              <h1 className="text-base font-semibold text-zinc-900 dark:text-zinc-50">
                Connect to your server
              </h1>
              <Field
                label="Server address"
                htmlFor="server"
                hint="Where your Cloud Mail MCP runs, the same address you open in your browser."
              >
                <Input
                  id="server"
                  // biome-ignore lint/a11y/noAutofocus: the only thing on this screen
                  autoFocus
                  value={server}
                  onChange={(e) => setServer(e.target.value)}
                  placeholder="mail.example.com"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                />
              </Field>
              {err && <Alert tone="error" title={err} />}
              <Button type="submit" className="w-full">
                Sign in with your browser
              </Button>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Your mail passwords stay on your server. This app only gets a sign-in you can end
                any time under Settings → Signed-in apps.
              </p>
            </form>
          )}
        </Card>
      </div>
    </main>
  );
}
