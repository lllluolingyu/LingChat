// Session sidebar: the stored-session list, switch/rename/delete, transcript
// replay, the chat title, and the mobile drawer. Owns the current session id
// — the URL hash holds it across reloads, the server's "hello" is
// authoritative for what this socket actually attached to.

import { api, reconnectNow } from "./connection.js";
import {
  addAgentMarkdown,
  addNote,
  addTodoCard,
  addToolCard,
  addUserMessage,
  clearThread,
  closeReply,
  compactNote,
  recordTiming,
  recordUsage,
  todoCounts,
  resetPendingTools,
  resolveToolCard,
  captureThreadView,
  restoreThreadView,
  showEmptyState,
} from "./thread.js";

const $ = (id) => document.getElementById(id);

const sessionListEl = $("session-list");
const chatTitleEl = $("chat-title");
const menuBtn = $("menu-btn");
const sidebarClose = $("sidebar-close");
const backdrop = $("backdrop");

let sessionId = /^#(?:token|entry)=/.test(location.hash) ? null : location.hash.slice(1) || null;
let pendingForkEdit = null; // {session, seq, text}; consumed after fork reconnect

// Monotonic guard for async thread loads: each loadThread() invalidates every
// older in-flight history fetch, so a slow response for session A can never
// paint into session B's just-cleared thread.
let threadGen = 0;
let listedSessions = null;

export function getSessionId() {
  return sessionId;
}

export function takePendingForkEdit(id) {
  if (!pendingForkEdit || pendingForkEdit.session !== id) return null;
  const pending = pendingForkEdit;
  pendingForkEdit = null;
  return pending;
}

// Adopt the server-confirmed session id (from "hello") and mirror it into the
// URL hash so a reload resumes the same conversation.
export function adoptSession(id) {
  threadGen++;
  sessionId = id || null;
  if (sessionId) history.replaceState(null, "", `#${sessionId}`);
  else history.replaceState(null, "", location.pathname);
}

export function setChatTitle(title) {
  const t = title || "New chat";
  chatTitleEl.textContent = t;
  chatTitleEl.title = t;
  document.title = title ? `${title} · LingChat` : "LingChat";
}

function relTime(iso) {
  const s = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

// --- listing ---------------------------------------------------------------

export async function refreshSessions() {
  let data;
  try {
    data = await (await api("/api/sessions")).json();
  } catch {
    return null;
  }
  if (!data.enabled) {
    listedSessions = null;
    renderSessionsDisabled(data.notice);
    return data;
  }
  listedSessions = data.sessions;
  renderSessionList(listedSessions);
  const current = data.sessions.find((s) => s.id === sessionId);
  if (current) setChatTitle(current.title);
  return data;
}

// Decide between stored history and the empty state without probing a
// fresh id (a transcript GET for a never-spoken session is a guaranteed
// 404 — the sidebar list we need anyway already knows the answer).
export async function loadThread() {
  const gen = ++threadGen;
  const data = await refreshSessions();
  if (gen !== threadGen) return false; // a newer load superseded this one
  if (!data) {
    // Listing failed (transient?) — fall back to probing directly.
    if (sessionId) await fetchHistory(sessionId, gen);
    else showEmptyState();
    return gen === threadGen;
  }
  const known =
    data.enabled && sessionId && data.sessions.some((s) => s.id === sessionId);
  if (known) await fetchHistory(sessionId, gen);
  else showEmptyState();
  return gen === threadGen;
}

function renderSessionsDisabled(notice) {
  sessionListEl.textContent = "";
  const note = document.createElement("div");
  note.className = "sidebar-note";
  note.textContent =
    notice || "session history is off for this profile (sessions.enabled: false)";
  sessionListEl.appendChild(note);
}

function dateGroup(iso) {
  const d = new Date(iso);
  const now = new Date();
  const startOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((startOf(now) - startOf(d)) / 86400000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return "Previous 7 days";
  if (days < 30) return "Previous 30 days";
  return "Older";
}

function renderSessionList(sessions) {
  sessionListEl.textContent = "";
  if (!sessions.length) {
    const empty = document.createElement("div");
    empty.className = "sidebar-empty";
    empty.textContent = "No conversations yet";
    sessionListEl.appendChild(empty);
    return;
  }
  let group = null;
  for (const s of sessions) {
    const g = dateGroup(s.updated_at);
    if (g !== group) {
      group = g;
      const label = document.createElement("div");
      label.className = "session-group";
      label.textContent = g;
      sessionListEl.appendChild(label);
    }
    sessionListEl.appendChild(sessionItem(s));
  }
}

function sessionItem(s) {
  const item = document.createElement("div");
  item.className = "session-item" + (s.id === sessionId ? " active" : "");

  const select = document.createElement("button");
  select.type = "button";
  select.className = "session-select";
  if (s.id === sessionId) select.setAttribute("aria-current", "true");

  const title = document.createElement("div");
  title.className = "session-title";
  title.textContent = s.title || "New chat";

  const time = document.createElement("div");
  time.className = "session-time";
  time.textContent = `${relTime(s.updated_at)} · ${s.message_count} msgs`;

  const actions = document.createElement("span");
  actions.className = "session-actions";

  const rename = document.createElement("button");
  rename.type = "button";
  rename.className = "icon-btn";
  rename.title = "Rename";
  rename.setAttribute("aria-label", rename.title);
  rename.innerHTML =
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.8 3.1l3.1 3.1L6 13.1l-3.6.5.5-3.6zM11.6 1.3l3.1 3.1" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  rename.addEventListener("click", (e) => {
    e.stopPropagation();
    startRename(item, title, s);
  });

  const del = document.createElement("button");
  del.type = "button";
  del.className = "icon-btn danger";
  del.title = "Delete";
  del.setAttribute("aria-label", del.title);
  del.innerHTML =
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.8 4.2h10.4M6.2 4V2.8h3.6V4M4 4.2l.7 9a1 1 0 0 0 1 .9h4.6a1 1 0 0 0 1-.9l.7-9M6.5 7v4.4M9.5 7v4.4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  del.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!item.classList.contains("confirm-delete")) {
      item.classList.add("confirm-delete");
      title.textContent = "Delete this chat and unused managed uploads? Other files stay.";
      del.title = "Click again to confirm";
      del.setAttribute("aria-label", del.title);
      setTimeout(() => {
        if (item.isConnected && item.classList.contains("confirm-delete")) {
          item.classList.remove("confirm-delete");
          title.textContent = s.title || "New chat";
          del.title = "Delete";
          del.setAttribute("aria-label", del.title);
        }
      }, 6500);
      return;
    }
    deleteSession(s.id);
  });

  actions.append(rename, del);
  select.append(title, time);
  item.append(select, actions);
  select.addEventListener("click", () => {
    closeSidebar();
    switchSession(s.id);
  });
  return item;
}

function startRename(item, titleEl, s) {
  if (item.querySelector(".session-rename-input")) return;
  const input = document.createElement("input");
  input.className = "session-rename-input";
  input.value = s.title || "";
  input.placeholder = "Session name";
  const select = titleEl.closest(".session-select");
  input.setAttribute("aria-label", input.placeholder);
  select.replaceWith(input);
  input.focus();
  input.select();

  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    const value = input.value.trim();
    input.replaceWith(select);
    if (save && value && value !== s.title) renameSession(s.id, value);
  };
  input.addEventListener("click", (e) => e.stopPropagation());
  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key !== "Enter" && e.key !== "Escape") return;
    e.preventDefault();
    finish(e.key === "Enter");
    select.focus();
  });
  input.addEventListener("blur", () => finish(true));
}

async function renameSession(id, title) {
  try {
    await api(`/api/sessions/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title }),
    });
  } catch {
    return;
  }
  refreshSessions();
}

// --- transcript replay -------------------------------------------------------

async function fetchHistory(id, gen) {
  let res;
  try {
    res = await api(`/api/sessions/${encodeURIComponent(id)}`);
  } catch {
    if (gen === threadGen) showEmptyState();
    return;
  }
  if (gen !== threadGen) return; // the thread moved on while we waited
  if (!res.ok) {
    // 404: fresh id, nothing stored yet.
    showEmptyState();
    return;
  }
  let data;
  try {
    data = await res.json();
  } catch {
    return;
  }
  if (gen !== threadGen) return;
  renderHistory(data.messages || [], data.events || []);
  if (data.title) setChatTitle(data.title);
}

function renderReplayEvent(event) {
  if (event.type === "compact") {
    for (const usage of event.usage || []) recordUsage(usage);
    addNote("compact", compactNote(event));
    return;
  }
  if (event.type === "turn_stats") {
    // Anchored to the user message that started the turn it measures.
    for (const usage of event.usage || []) recordUsage(usage);
    if (event.delegated?.records?.length) {
      const tokens = event.delegated.records.reduce((n, r) => n + r.usage.input_tokens + r.usage.output_tokens, 0);
      addNote("usage", `Workers: ${tokens} tokens`);
    }
    if (event.timing) recordTiming(event.timing);
    return;
  }
  if (event.type === "todos") {
    const { done, total } = todoCounts(event.todos);
    addTodoCard(event.todos, total ? `Todos ${done}/${total}` : "Todo list cleared");
    return;
  }
  if (event.type === "skill_state") {
    for (const name of event.activated || []) {
      addNote("skill", `Skill activated: ${name}`);
    }
    for (const name of event.deactivated || []) {
      addNote("skill", `Skill deactivated: ${name}`);
    }
  }
}

export function renderSnapshot(data) {
  threadGen++; // invalidate any older HTTP replay before attaching the live stream
  renderHistory(data.messages || [], data.events || []);
}

function renderHistory(messages, events = []) {
  // Stored-message shapes (see server._stored_to_display), not the
  // streaming event shapes main.js deals in. Durable runtime events are
  // anchored after a stable message seq, so replay recreates their original
  // position even after a restart or Edit branch.
  const view = captureThreadView();
  clearThread(true);
  const byMessage = new Map();
  const orderedEvents = [...events].sort(
    (left, right) => (left.event_seq ?? -1) - (right.event_seq ?? -1),
  );
  for (const event of orderedEvents) {
    if (!Number.isInteger(event.message_seq)) continue;
    const anchored = byMessage.get(event.message_seq) || [];
    anchored.push(event);
    byMessage.set(event.message_seq, anchored);
  }
  for (const m of messages) {
    if (m.role === "user") {
      if (m.name === "monitor") addNote("monitor", m.text);
      else addUserMessage(m.text, m.attachments || [], m.name === "media", m.seq);
    } else if (m.role === "assistant") {
      if (m.text) {
        const forkSeq = (m.tool_calls || []).length ? null : m.seq;
        addAgentMarkdown(m.text, forkSeq);
      }
      for (const tc of m.tool_calls || []) {
        addToolCard(tc.id, tc.name, tc.arguments);
      }
      if (m.error) addNote("error", m.error);
    } else if (m.role === "tool") {
      resolveToolCard(m.id, m.name, m.ok, m.content, m.attachments || []);
    }
    for (const event of byMessage.get(m.seq) || []) renderReplayEvent(event);
  }
  closeReply();
  resetPendingTools(); // anything unresolved belongs to a crashed turn; don't pair it later
  if (!messages.length) showEmptyState();
  restoreThreadView(view);
}

// --- switching ---------------------------------------------------------------

function switchSession(id, forkEdit = null) {
  if (id && id === sessionId) return;
  pendingForkEdit = forkEdit;
  adoptSession(id);
  clearThread();
  setChatTitle(listedSessions?.find((s) => s.id === id)?.title);
  if (listedSessions) renderSessionList(listedSessions);
  reconnectNow();
}

export async function showBusySession(id, external) {
  if (!id || id !== sessionId) return;
  const gen = ++threadGen;
  clearThread();
  await fetchHistory(id, gen);
  if (gen !== threadGen) return;
  addNote(
    "error",
    external ? "Another end is using this session." : "This session is open in another tab.",
    external ? { label: "Fork chat", run: () => forkCurrentSession(null) } : undefined,
  );
}

export async function forkCurrentSession(throughSeq, regenerateText = undefined) {
  const source = sessionId;
  if (!source || (throughSeq !== null && (!Number.isInteger(throughSeq) || throughSeq < 0))) return false;
  let response;
  try {
    response = await api(`/api/sessions/${encodeURIComponent(source)}/fork`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ through_seq: throughSeq }),
    });
  } catch {
    addNote("error", "Could not fork this conversation.");
    return false;
  }
  if (!response.ok) {
    let message = "Could not fork this conversation.";
    try {
      const data = await response.json();
      if (data.detail) message = data.detail;
    } catch {
      /* use the stable fallback */
    }
    addNote("error", message);
    return false;
  }
  let forked;
  try {
    forked = await response.json();
  } catch {
    addNote("error", "The fork response was not valid JSON.");
    return false;
  }
  if (!forked.id) {
    addNote("error", "The fork response did not include a session id.");
    return false;
  }
  // If the user navigated elsewhere while the request was in flight, keep the
  // successfully-created fork in the sidebar but do not steal their new view.
  if (sessionId !== source) {
    refreshSessions();
    return true;
  }
  const forkEdit =
    regenerateText === undefined
      ? null
      : { session: forked.id, seq: throughSeq, text: regenerateText };
  switchSession(forked.id, forkEdit);
  return true;
}

export function newChat() {
  closeSidebar();
  switchSession(null);
}

async function deleteSession(id) {
  let res;
  try {
    res = await api(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
  } catch {
    return;
  }
  if (res.status === 409) {
    addNote("error", "Close this chat first — it is the open session (use New chat).");
    return;
  }
  refreshSessions();
}

// --- mobile drawer -------------------------------------------------------------

function openSidebar() {
  document.body.classList.add("sidebar-open");
  backdrop.hidden = false;
}

function closeSidebar() {
  document.body.classList.remove("sidebar-open");
  backdrop.hidden = true;
}

menuBtn.addEventListener("click", openSidebar);
sidebarClose.addEventListener("click", closeSidebar);
backdrop.addEventListener("click", closeSidebar);
