import "./styles.css";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Redirect, Route, Router, Switch, useLocation } from "wouter";
import { AskHost } from "./components/ask";
import { Shell } from "./components/Shell";
import { Spinner } from "./components/ui";
import { connectDesktopServer, type DesktopSession, desktop } from "./desktop/bridge";
import { DesktopSignIn } from "./desktop/SignIn";
import { ApiError, api, type Me, runsServer } from "./lib/api";

/** Built for the desktop app (vite --mode desktop): no cookies, a server chosen in the app. */
const DESKTOP = import.meta.env.MODE === "desktop";

import { AccountDetailPage, AccountsPage, AddAccountPage } from "./pages/Accounts";
import { ApprovalsPage, AuditPage } from "./pages/Activity";
import { AgentDetailPage, AgentsPage, PermissionsPage } from "./pages/Agents";
import { LoginPage } from "./pages/Auth";
import { ChatPage } from "./pages/Chat";
import { ConnectPage } from "./pages/Connect";
import { ImportPage } from "./pages/Import";
import { MailPage } from "./pages/Mail";
import { MigrationsPage } from "./pages/Migrations";
import { MemberSettingsPage, SettingsPage } from "./pages/Settings";
import { SetupWizard } from "./pages/Setup";
import { SortingPage } from "./pages/Sorting";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (n, e) => !(e instanceof ApiError && e.status < 500) && n < 2,
      refetchOnWindowFocus: false,
    },
  },
});

function App({ desktopServer }: { desktopServer?: string }) {
  const [location, navigate] = useLocation();
  const setup = useQuery({
    queryKey: ["setup"],
    queryFn: () => api<{ needsSetup: boolean; hasUsers: boolean }>("/setup/status"),
  });
  const me = useQuery({
    queryKey: ["me"],
    queryFn: () => api<{ user: Me }>("/auth/me"),
    enabled: setup.data?.hasUsers === true,
  });

  // Desktop: mailto: links opened with the app, and notifications asking to open a message.
  useEffect(() => {
    if (!DESKTOP) return;
    const off = desktop.onOpen((t) => {
      if (t.mailto) navigate(`/mail?compose=${encodeURIComponent(t.mailto)}`);
      else if (t.messageId) navigate(`/mail?open=${t.messageId}`);
    });
    // The app was signed out (on the server, or its sign-in expired): back to the sign-in screen.
    const signedOut = () => void queryClient.resetQueries();
    window.addEventListener("cmcp-signed-out", signedOut);
    return () => {
      window.removeEventListener("cmcp-signed-out", signedOut);
      void off.then((f) => f());
    };
  }, [navigate]);

  if (setup.isLoading || (setup.data?.hasUsers && me.isLoading)) return <Spinner />;
  if (setup.error)
    return (
      <p className="p-8 text-red-600">
        Can't reach the Cloud Mail MCP server{desktopServer ? ` at ${desktopServer}` : ""}.
      </p>
    );
  if (DESKTOP && (setup.data?.needsSetup || !setup.data?.hasUsers))
    return (
      <p className="p-8 text-zinc-700 dark:text-zinc-300">
        Finish setting up this server in your browser first: {desktopServer}/admin/
      </p>
    );
  // Brand-new server: setup wizard starts by creating the owner account.
  if (setup.data && !setup.data.hasUsers) return <SetupWizard key="owner" hasUsers={false} />;
  // Not signed in, or the session expired/was revoked.
  if (me.isError || !me.data)
    return DESKTOP ? (
      <DesktopSignIn last={desktopServer ?? null} onSignedIn={() => window.location.reload()} />
    ) : (
      <LoginPage />
    );
  // Owner exists but setup isn't finished: continue the wizard.
  if (setup.data?.needsSetup) return <SetupWizard key="settings" hasUsers />;
  // An AI app is asking to connect (OAuth): full-page consent, no admin chrome.
  if (location === "/connect") return <ConnectPage />;

  // Members and viewers: their mail, and the apps they signed in to.
  if (!runsServer(me.data.user))
    return (
      <Shell me={me.data.user}>
        <Switch>
          <Route path="/mail" component={MailPage} />
          <Route path="/settings" component={MemberSettingsPage} />
          <Route>
            <Redirect to="/mail" />
          </Route>
        </Switch>
      </Shell>
    );

  return (
    <Shell me={me.data.user}>
      <Switch>
        <Route path="/accounts" component={AccountsPage} />
        <Route path="/accounts/new" component={AddAccountPage} />
        <Route path="/accounts/import" component={ImportPage} />
        <Route path="/accounts/:id">{(p) => <AccountDetailPage key={p.id} id={p.id} />}</Route>
        <Route path="/settings" component={SettingsPage} />
        <Route path="/mail" component={MailPage} />
        <Route path="/chat" component={ChatPage} />
        <Route path="/agents" component={AgentsPage} />
        <Route path="/agents/:id">{(p) => <AgentDetailPage key={p.id} id={p.id} />}</Route>
        <Route path="/permissions" component={PermissionsPage} />
        <Route path="/approvals" component={ApprovalsPage} />
        <Route path="/sorting" component={SortingPage} />
        <Route path="/audit" component={AuditPage} />
        <Route path="/migrations" component={MigrationsPage} />
        <Route>
          <Redirect to={DESKTOP ? "/mail" : "/accounts"} />
        </Route>
      </Switch>
    </Shell>
  );
}

/**
 * Desktop: until the app is signed in to a server, show the sign-in screen; then the usual panel,
 * talking to that server with the app's token.
 */
function DesktopApp() {
  const [session, setSession] = useState<DesktopSession | null>(null);
  useEffect(() => {
    void desktop.session().then(setSession);
  }, []);
  if (!session) return <Spinner />;
  if (!session.server || !session.signedIn)
    return (
      <DesktopSignIn
        last={session.server}
        onSignedIn={(s) => {
          void queryClient.resetQueries();
          setSession(s);
        }}
      />
    );
  connectDesktopServer(session.server);
  return <App desktopServer={session.server} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <Router base={DESKTOP ? "" : "/admin"}>{DESKTOP ? <DesktopApp /> : <App />}</Router>
      <AskHost />
    </QueryClientProvider>
  </StrictMode>,
);
