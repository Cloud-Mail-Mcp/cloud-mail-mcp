import { setApiTransport } from "../lib/api";

/**
 * The desktop app's native side (apps/desktop/src-tauri). The panel talks to it through Tauri's
 * global API (`withGlobalTauri`), so the web build needs no Tauri packages. The native side keeps
 * the sign-in: the refresh token lives in the Mac's Keychain or Windows' Credential Manager and never
 * reaches this page.
 */
interface TauriGlobal {
  core: {
    invoke: <T>(
      cmd: string,
      args?: Record<string, unknown> | Uint8Array,
      options?: { headers: Record<string, string> },
    ) => Promise<T>;
  };
  event: { listen: <T>(event: string, cb: (e: { payload: T }) => void) => Promise<() => void> };
}
const tauri = () => (window as unknown as { __TAURI__: TauriGlobal }).__TAURI__;

export interface DesktopSession {
  /** The server's address, e.g. "https://mail.example.com" (null: none chosen yet). */
  server: string | null;
  signedIn: boolean;
}

export const desktop = {
  session: () => tauri().core.invoke<DesktopSession>("session"),
  /** Opens the browser to sign in; resolves once the app has its tokens. */
  signIn: (server: string) => tauri().core.invoke<DesktopSession>("sign_in", { server }),
  cancelSignIn: () => tauri().core.invoke<void>("cancel_sign_in"),
  signedOut: () => tauri().core.invoke<void>("sign_out"),
  accessToken: () => tauri().core.invoke<string | null>("access_token"),
  /** After a 401 with `failed`: a fresh token (false: signed out). */
  refresh: (failed: string | null) => tauri().core.invoke<boolean>("refresh", { failed }),
  saveFile: async (name: string, data: Blob) =>
    tauri().core.invoke<void>("save_download", new Uint8Array(await data.arrayBuffer()), {
      headers: { "x-file-name": encodeURIComponent(name) },
    }),
  /**
   * mailto: links opened with the app (and New message in the app's icon menu). They wait on the native
   * side until the window takes them, so one that launched the app isn't lost.
   */
  onOpen: (cb: (target: { mailto?: string; messageId?: number }) => void) => {
    const drain = async () => {
      const list =
        await tauri().core.invoke<Array<{ mailto?: string; messageId?: number }>>("pending_open");
      for (const t of list) cb(t);
    };
    void drain();
    return tauri().event.listen("open-pending", () => void drain());
  },
};

/** Point the panel's API calls at the signed-in server. */
export function connectDesktopServer(server: string) {
  setApiTransport({
    base: server.replace(/\/+$/, ""),
    token: desktop.accessToken,
    refresh: desktop.refresh,
    saveFile: desktop.saveFile,
    signedOut: desktop.signedOut,
  });
}
