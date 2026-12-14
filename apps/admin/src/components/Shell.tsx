import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Link, useLocation } from "wouter";
import { type Me, runsServer, signOut } from "../lib/api";
import { Logo } from "./ui";

const nav: Array<{ href: string; label: string; soon?: boolean }> = [
  { href: "/mail", label: "Mail" },
  { href: "/chat", label: "Chat" },
  { href: "/agents", label: "Agents" },
  { href: "/permissions", label: "Permissions" },
  { href: "/approvals", label: "Approvals" },
  { href: "/sorting", label: "Spam & sorting" },
  { href: "/audit", label: "Audit log" },
  { href: "/migrations", label: "Migrations" },
  { href: "/accounts", label: "Accounts" },
  { href: "/settings", label: "Settings" },
];

/** Pages for everyone; the others need an owner or admin. */
const EVERYONE = ["/mail", "/settings"];
const pagesFor = <T extends { href: string }>(me: Me, pages: T[]) =>
  runsServer(me) ? pages : pages.filter((p) => EVERYONE.includes(p.href));

const active = (location: string, href: string) =>
  location === href || location.startsWith(`${href}/`);

/** Phones: the pages used most, in reach of a thumb; everything else is under More. */
const TABS: Array<{ href: string; label: string; icon: string }> = [
  { href: "/mail", label: "Mail", icon: "M3 6.5h18v11H3zM3 7l9 6.5L21 7" },
  { href: "/chat", label: "Chat", icon: "M4 5h16v11h-9l-4 3.5V16H4z" },
  {
    href: "/approvals",
    label: "Approvals",
    icon: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M8 12.2l2.8 2.8L16 9.6",
  },
];
const MORE = "M5 12h.01M12 12h.01M19 12h.01";

function TabIcon({ d }: { d: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={d === MORE ? 3 : 1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="size-6"
    >
      <path d={d} />
    </svg>
  );
}

function PhoneTabs({ me, location, logout }: { me: Me; location: string; logout: () => void }) {
  const [more, setMore] = useState(false);
  const tabs = pagesFor(me, TABS);
  const rest = pagesFor(me, nav).filter((n) => !n.soon && !tabs.some((t) => t.href === n.href));
  const tab = (on: boolean) =>
    `flex flex-1 flex-col items-center gap-0.5 py-1.5 text-[11px] ${
      on ? "text-blue-600 dark:text-blue-400" : "text-zinc-500 dark:text-zinc-400"
    }`;
  return (
    <div className="relative shrink-0 md:hidden">
      {more && (
        <>
          <button
            type="button"
            aria-label="Close menu"
            onClick={() => setMore(false)}
            className="fixed inset-0 z-30 bg-black/30"
          />
          <nav
            id="more-menu"
            aria-label="More"
            className="absolute inset-x-0 bottom-full z-40 max-h-[70dvh] overflow-y-auto rounded-t-xl border-t border-zinc-200 bg-white p-2 shadow-lg dark:border-zinc-800 dark:bg-zinc-900"
          >
            {rest.map((n) => (
              <Link
                key={n.href}
                href={n.href}
                onClick={() => setMore(false)}
                aria-current={active(location, n.href) ? "page" : undefined}
                className={`block rounded-md px-4 py-3 text-base ${
                  active(location, n.href)
                    ? "font-medium text-blue-700 dark:text-blue-300"
                    : "text-zinc-800 dark:text-zinc-200"
                }`}
              >
                {n.label}
              </Link>
            ))}
            <div className="mt-1 flex items-center justify-between gap-3 border-t border-zinc-200 px-4 py-3 dark:border-zinc-800">
              <span className="min-w-0 truncate text-sm text-zinc-500">{me.name ?? me.email}</span>
              <button
                type="button"
                onClick={logout}
                className="shrink-0 text-sm text-zinc-600 underline dark:text-zinc-300"
              >
                Sign out
              </button>
            </div>
          </nav>
        </>
      )}
      <nav
        aria-label="Main"
        className="relative z-40 flex border-t border-zinc-200 bg-white pb-[env(safe-area-inset-bottom)] dark:border-zinc-800 dark:bg-zinc-900"
      >
        {tabs.map((t) => (
          <Link
            key={t.href}
            href={t.href}
            onClick={() => setMore(false)}
            aria-current={active(location, t.href) ? "page" : undefined}
            className={tab(!more && active(location, t.href))}
          >
            <TabIcon d={t.icon} />
            {t.label}
          </Link>
        ))}
        <button
          type="button"
          onClick={() => setMore((m) => !m)}
          aria-expanded={more}
          aria-controls="more-menu"
          className={tab(more || rest.some((n) => active(location, n.href)))}
        >
          <TabIcon d={MORE} />
          More
        </button>
      </nav>
    </div>
  );
}

export function Shell({ me, children }: { me: Me; children: ReactNode }) {
  const [location] = useLocation();
  const qc = useQueryClient();
  const logout = async () => {
    await signOut();
    // Drop every cached response (mail data included) and re-check the session.
    await qc.resetQueries();
  };

  return (
    <div className="flex h-dvh bg-zinc-50 pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)] dark:bg-zinc-950">
      <aside className="hidden w-56 shrink-0 flex-col border-r border-zinc-200 bg-white md:flex dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex items-center gap-2 px-5 py-4">
          <Logo size={28} />
          <span className="font-semibold text-zinc-900 dark:text-zinc-50">Cloud Mail MCP</span>
        </div>
        <nav className="flex-1 space-y-0.5 px-3 py-2" aria-label="Main">
          {pagesFor(me, nav).map((n) => {
            const on = active(location, n.href);
            return (
              <Link
                key={n.href}
                href={n.href}
                aria-current={on ? "page" : undefined}
                className={`flex items-center justify-between rounded-md px-3 py-2 text-sm ${
                  on
                    ? "bg-blue-50 font-medium text-blue-700 dark:bg-blue-950/50 dark:text-blue-300"
                    : "text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
                }`}
              >
                {n.label}
                {n.soon && (
                  <span className="text-[10px] uppercase tracking-wide text-zinc-400">soon</span>
                )}
              </Link>
            );
          })}
        </nav>
        <div className="border-t border-zinc-200 px-5 py-4 text-sm dark:border-zinc-800">
          <p className="truncate font-medium text-zinc-800 dark:text-zinc-200">
            {me.name ?? me.email}
          </p>
          <p className="truncate text-xs text-zinc-500">{me.email}</p>
          <button
            type="button"
            onClick={logout}
            className="mt-2 text-xs text-zinc-500 underline hover:text-zinc-800 dark:hover:text-zinc-200"
          >
            Sign out
          </button>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          {location.startsWith("/mail") ? (
            <main className="min-h-0 flex-1">{children}</main>
          ) : (
            <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-8 sm:px-8">{children}</main>
          )}
        </div>
        <PhoneTabs me={me} location={location} logout={logout} />
      </div>
    </div>
  );
}
