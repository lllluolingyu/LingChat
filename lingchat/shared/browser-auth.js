// Per-tab credentials for both desktop clients. Clear the address bar before
// touching storage, which can throw in private or locked-down browser modes.
export function browserAccess(storageKey, header, win = window) {
  const { location } = win;
  const fragment = new URLSearchParams(location.hash.slice(1));
  const entry = fragment.get("entry");
  const params = new URLSearchParams(location.search);
  const incoming = fragment.get("token") || params.get("token");
  if (entry || incoming) {
    const session = fragment.has("token") || entry ? "" : location.hash;
    params.delete("token");
    const query = params.toString();
    win.history.replaceState(null, "", location.pathname + (query ? "?" + query : "") + session);
  }

  async function signIn() {
    let value = incoming;
    if (entry) {
      const response = await win.fetch("/api/browser-login", {
        method: "POST", headers: { "X-Browser-Entry": entry }, redirect: "error",
      });
      if (!response.ok) throw new Error("Launch link unavailable");
      value = (await response.json()).token;
    }
    try {
      if (value) win.sessionStorage.setItem(storageKey, value);
      else value = win.sessionStorage.getItem(storageKey);
    } catch {
      // Keep the current page usable even when tab storage is blocked.
    }
    return value || "";
  }
  const ready = signIn().catch(() => "");

  async function api(path, options = {}) {
    const url = new URL(path, location.origin);
    if (url.origin !== location.origin) throw new Error("Expected a local API path");
    const headers = new Headers(options.headers);
    const token = await ready;
    if (token) headers.set(header, token);
    return win.fetch(path, { ...options, headers, redirect: "error" });
  }

  async function socket(session, current) {
    const query = session ? "?session=" + encodeURIComponent(session) : "";
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const url = scheme + "://" + location.host + "/ws" + query;
    if (!(await ready)) return current() ? new win.WebSocket(url) : null;
    const response = await api("/api/ws-ticket" + query, { method: "POST" });
    if (!response.ok) throw new Error("Connection unavailable");
    const { ticket } = await response.json();
    if (!current()) return null;
    return new win.WebSocket(url, ["lingchat.v2", "ticket." + ticket]);
  }
  return { api, socket };
}
