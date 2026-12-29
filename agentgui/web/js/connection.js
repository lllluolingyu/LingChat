/* Adapted from LingChat; Copyright LingChat contributors; Apache-2.0. */
// Authenticated transport: the per-launch auth token, the REST wrapper, the
// WebSocket lifecycle (connect/reconnect/switch), the connection status pill,
// and the local shell-confirmation queue. Pending approvals belong to the
// server-side session; each handshake restores the viewer's queue.
//
// Cross-module needs (who is the current session, what to do with an inbound
// message, refreshing the composer when connectivity flips) are injected via
// initConnection() so this module imports nothing that imports it back.

import { browserAccess } from "/shared/browser-auth.js";
import { abandonStreaming, hideTyping } from "./thread.js";
import { t } from "./i18n.js";

const $ = (id) => document.getElementById(id);

const statusPill = $("status-pill");
const statusText = $("status-text");
const connBanner = $("conn-banner");
const confirmEl = $("confirm");
const confirmCmd = $("confirm-cmd");
const confirmRunner = $("confirm-runner");
const confirmAllow = $("confirm-allow");
const confirmAllowSession = $("confirm-allow-session");
const confirmDeny = $("confirm-deny");

const access = browserAccess("agentgui-token", "X-AgentGUI-Token");
export const api = access.api;
let opening = 0;

let ws = null;
let everConnected = false;
let switching = false; // intentional reconnect to another session
let suppressReconnect = false; // session open in another tab
let reconnectTimer = null;

// Injected by main.js at boot: {getSession, onMessage, onConnectedChange, focusInput}.
let hooks = {
  getSession: () => null,
  onMessage: () => {},
  onConnectedChange: () => {},
  focusInput: () => {},
};

export function initConnection(options) {
  hooks = Object.assign(hooks, options);
  setStatus("connecting");
}

// --- status -------------------------------------------------------------------

const STATUS_KEYS = {
  connected: "conn.connected",
  connecting: "conn.connecting",
  reconnecting: "conn.reconnecting",
  offline: "conn.offline",
};

let statusState = "connecting";

function setStatus(state) {
  statusState = state;
  statusPill.dataset.state = state;
  statusText.textContent = t(STATUS_KEYS[state]);
  connBanner.hidden = state !== "reconnecting";
  hooks.onConnectedChange(state === "connected");
}

// Re-label the pill after a language change without touching the socket.
export function refreshStatusLabel() {
  showGrants(grantCount);
  statusText.textContent = t(STATUS_KEYS[statusState]);
}

export function socketOpen() {
  return ws !== null && ws.readyState === WebSocket.OPEN;
}

export function wsSend(obj) {
  if (!socketOpen()) return false;
  ws.send(JSON.stringify(obj));
  return true;
}

// --- lifecycle ----------------------------------------------------------------

export async function connect() {
  const attempt = ++opening;
  reconnectTimer = null;
  const sessionId = hooks.getSession();
  if (!sessionId) { setStatus("offline"); return; }
  const current = () => attempt === opening && !suppressReconnect && sessionId === hooks.getSession();
  let sock;
  try {
    sock = await access.socket(sessionId, current);
  } catch {
    if (current()) {
      setStatus(everConnected ? "reconnecting" : "connecting");
      if (!reconnectTimer) reconnectTimer = setTimeout(connect, 1500);
    }
    return;
  }
  if (!sock) return;
  if (!current()) { sock.close(); return; }
  ws = sock;
  // Handlers ignore stale sockets: an abandoned CONNECTING socket may close
  // long after a newer one took over, and must not trigger a reconnect.
  const stale = () => sock !== ws;

  sock.addEventListener("open", () => {
    if (stale()) return;
    everConnected = true;
    setStatus("connected");
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  });
  sock.addEventListener("message", (ev) => {
    if (switching || stale()) return;
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    hooks.onMessage(msg);
  });
  sock.addEventListener("close", (event) => {
    if (stale()) return;
    abandonStreaming();
    hideTyping();
    // The next handshake restores approvals still waiting on the server.
    resetConfirms();
    if (!switching && [4401, 4403, 4404, 4411].includes(event.code)) suppressReconnect = true;
    if (suppressReconnect) {
      setStatus("offline");
      return;
    }
    if (switching) {
      // Intentional reconnect to another session — no scary banner.
      switching = false;
      setStatus("connecting");
      connect();
      return;
    }
    setStatus(everConnected ? "reconnecting" : "connecting");
    // Auto-reconnect with a small delay; ?session= makes it a resume.
    if (!reconnectTimer) reconnectTimer = setTimeout(connect, 1500);
  });
  sock.addEventListener("error", () => sock.close());
}

export function reconnectNow() {
  suppressReconnect = false;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (
    ws &&
    (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)
  ) {
    switching = true;
    // A session switch can happen before the initial handshake completes.
    // Close that CONNECTING socket too: replacing it without closing would
    // leave a stale server connection holding the old session attachment.
    ws.close(); // close handler reconnects immediately
  } else {
    switching = false;
    setStatus("connecting");
    connect();
  }
}

// Stop auto-reconnecting (the session is open in another tab); the next
// reconnectNow() — e.g. picking another session — lifts it.
export function suspendReconnect() {
  opening++;
  suppressReconnect = true;
  setStatus("offline");
}

// --- confirm modal ---------------------------------------------------------------

// Confirmations are queued: parallel tool calls can request several at once,
// each with its own id, and we resolve them one modal at a time by id so an
// approval is never misrouted to the wrong command.
const grantButton = $("clear-grants");
let grantCount = 0;
export function showGrants(count = 0) {
  grantCount = count;
  grantButton.hidden = !count;
  grantButton.textContent = t("approval.clear", { count });
}
grantButton.addEventListener("click", () => wsSend({type:"clear_command_grants"}));

let confirmQueue = []; // [{command, id, pattern, runner}]

export function showConfirm(request) {
  if (!request.id || confirmQueue.some(item => item.id === request.id)) return;
  confirmQueue.push(request);
  renderConfirm(confirmQueue.length === 1);
}

function renderConfirm(resetFocus = true) {
  const item = confirmQueue[0];
  if (!item) { confirmEl.close(); return; }
  const pending = confirmQueue.length > 1 ? " · " + confirmQueue.length + " " + t("approval.waiting") : "";
  $("confirm-title").textContent = (item.title || t("approval.title")) + pending;
  confirmCmd.textContent = item.detail || "";
  confirmRunner.textContent = [item.boundary, item.diff].filter(Boolean).join("\n");
  confirmRunner.className = "approval-diff";
  confirmRunner.hidden = !item.boundary && !item.diff;
  confirmAllowSession.hidden = !item.options?.includes("session");
  confirmAllowSession.textContent = t(item.scope === "exact_command" ? "approval.command"
    : item.scope === "exact_action" ? "approval.action"
    : item.scope === "native" ? "approval.native" : "approval.allow_session");
  if (!confirmEl.open) confirmEl.showModal();
  if (resetFocus) confirmDeny.focus();
}

function answerConfirm(approved, scope = "once") {
  const item = confirmQueue.shift();
  if (item) wsSend({ type: "approval_response", id: item.id, decision: approved ? scope : "deny" });
  renderConfirm();
  if (!confirmQueue.length) hooks.focusInput();
}

export function resetConfirms() {
  confirmQueue = [];
  confirmEl.close();
}

confirmAllow.addEventListener("click", () => answerConfirm(true));
confirmAllowSession.addEventListener("click", () => answerConfirm(true, "session"));
confirmDeny.addEventListener("click", () => answerConfirm(false));
// Native modal focus containment; Escape denies just the current queued item.
confirmEl.addEventListener("cancel", (event) => {
  event.preventDefault();
  answerConfirm(false);
});
