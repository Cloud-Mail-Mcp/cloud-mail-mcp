import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, relTime } from "../lib/api";
import { Alert, Button, Card, Spinner } from "./ui";

interface Device {
  id: string;
  name: string;
  clientId: string;
  signedInAt: string;
  lastUsedAt: string | null;
  ip: string | null;
  userAgent: string | null;
  current: boolean;
}

/**
 * Apps you signed in to as yourself (the Cloud Mail MCP desktop app). They act with your own
 * access, so each can be signed out here. AI agents are managed under Agents instead.
 */
export function SignedInAppsCard() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["devices"],
    queryFn: () => api<{ devices: Device[] }>("/auth/devices"),
  });
  const signOut = useMutation({
    mutationFn: (id: string) => api(`/auth/devices/${id}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["devices"] }),
  });
  const devices = q.data?.devices ?? [];
  return (
    <Card title="Signed-in apps">
      <div className="space-y-3">
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          Apps you signed in to with your own account, such as the Cloud Mail MCP desktop app. They
          can do what you can do here. AI agents are listed under Agents.
        </p>
        {q.isLoading ? (
          <Spinner />
        ) : q.error ? (
          <Alert tone="error" title={(q.error as Error).message} />
        ) : devices.length === 0 ? (
          <p className="text-sm text-zinc-500 dark:text-zinc-400">No apps are signed in.</p>
        ) : (
          <ul className="divide-y divide-zinc-200 rounded-md border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
            {devices.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center gap-3 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-zinc-800 dark:text-zinc-200">
                    {d.name}
                    {d.current && <span className="ml-2 text-xs text-zinc-500">(this app)</span>}
                  </p>
                  <p className="truncate text-xs text-zinc-500 dark:text-zinc-400">
                    Signed in {relTime(d.signedInAt)} · last used {relTime(d.lastUsedAt)}
                    {d.ip ? ` · ${d.ip}` : ""}
                  </p>
                </div>
                <Button
                  variant="secondary"
                  className="px-2.5 py-1 text-xs"
                  busy={signOut.isPending && signOut.variables === d.id}
                  onClick={() => signOut.mutate(d.id)}
                >
                  Sign out
                </Button>
              </li>
            ))}
          </ul>
        )}
        {signOut.error && <Alert tone="error" title={(signOut.error as Error).message} />}
      </div>
    </Card>
  );
}
