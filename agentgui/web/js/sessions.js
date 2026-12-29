/* Adapted from LingChat; Copyright LingChat contributors; Apache-2.0. */
// Session sidebar: the stored-session list, switch/rename/delete, transcript
// replay, the chat title, and the mobile drawer. Owns the current session id
// — the URL hash holds it across reloads, the server's "hello" is
// authoritative for what this socket actually attached to.

import { api, reconnectNow } from "./connection.js";
import { t } from "./i18n.js";
import { markFor } from "./marks.js";
import {
  addAgentMarkdown,
  addNote,
  addPluginNote,
  addTodoCard,
  addToolCard,
  addUserMessage,
  clearThread,
  closeReply,
  appendThinking,
  todoCounts,
  recordTiming,
  recordUsage,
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
  if ((id || null) !== sessionId) threadGen++;
  sessionId = id || null;
  if (sessionId) history.replaceState(null, "", `#${sessionId}`);
  else history.replaceState(null, "", location.pathname);
}

let storedTitle = ""; // the server's title, "" for an unnamed conversation

export function setChatTitle(title) {
  storedTitle = title || "";
  const shown = storedTitle || t("app.new_chat");
  chatTitleEl.textContent = shown;
  chatTitleEl.title = shown;
  document.title = storedTitle ? `${storedTitle} · Agent Chat` : "Agent Chat";
}

// An unnamed conversation shows a translated placeholder, so the heading has to
// be repainted when the language changes.
export function refreshChatTitle() {
  setChatTitle(storedTitle);
}

function relTime(iso) {
  const s = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return t("time.now");
  if (s < 3600) return t("time.minutes", { n: Math.floor(s / 60) });
  if (s < 86400) return t("time.hours", { n: Math.floor(s / 3600) });
  return t("time.days", { n: Math.floor(s / 86400) });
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
  if (data.temporary) $("temporary-history").hidden = false;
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
  note.textContent = notice || t("sessions.disabled");
  sessionListEl.appendChild(note);
}

function dateGroup(iso) {
  const d = new Date(iso);
  const now = new Date();
  const startOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((startOf(now) - startOf(d)) / 86400000);
  if (days <= 0) return t("group.today");
  if (days === 1) return t("group.yesterday");
  if (days < 7) return t("group.week");
  if (days < 30) return t("group.month");
  return t("group.older");
}

function renderSessionList(sessions) {
  sessionListEl.textContent = "";
  if (!sessions.length) {
    const empty = document.createElement("div");
    empty.className = "sidebar-empty";
    empty.textContent = t("sessions.empty");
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
  title.textContent = s.title || t("app.new_chat");

  // The mark says which agent at a glance; the word stays for the backends that
  // share the fallback glyph.
  const badge = document.createElement("span");
  badge.className = "backend-badge";
  badge.innerHTML = markFor(s.backend || "");
  badge.append(s.backend || t("sessions.agent"));
  title.prepend(badge);

  const time = document.createElement("div");
  time.className = "session-time";
  time.textContent = `${relTime(s.updated_at)} · ${t("sessions.messages", { count: s.message_count })}`;

  const actions = document.createElement("span");
  actions.className = "session-actions";

  const rename = document.createElement("button");
  rename.type = "button";
  rename.className = "icon-btn";
  rename.title = t("sessions.rename");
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
  del.title = t("sessions.delete");
  del.setAttribute("aria-label", del.title);
  del.innerHTML =
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.8 4.2h10.4M6.2 4V2.8h3.6V4M4 4.2l.7 9a1 1 0 0 0 1 .9h4.6a1 1 0 0 0 1-.9l.7-9M6.5 7v4.4M9.5 7v4.4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  del.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!item.classList.contains("confirm-delete")) {
      item.classList.add("confirm-delete");
      title.textContent = t(s.owns_native ? "sessions.delete_owned" : "sessions.delete_confirm");
      del.title = t("sessions.delete_again");
      del.setAttribute("aria-label", del.title);
      setTimeout(() => {
        if (item.isConnected && item.classList.contains("confirm-delete")) {
          item.classList.remove("confirm-delete");
          title.textContent = s.title || t("app.new_chat");
          del.title = t("sessions.delete");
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
  input.placeholder = t("sessions.name");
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
  renderHistory(data.turns || []);
  if (data.title) setChatTitle(data.title);
}

export function renderSnapshot(data) {
  threadGen++; // invalidate any older HTTP replay before attaching the live stream
  renderHistory(data.turns || []);
}

function renderHistory(turns) {
  const view = captureThreadView();
  clearThread(true);
  for (const turn of turns) {
    let text = "";
    let sawText = false;
    const flush = (seq = null) => {
      if (text) { addAgentMarkdown(text, seq); text = ""; }
    };
    for (const frame of turn.frames) {
      switch (frame.type) {
        case "user":
          flush();
          if (frame.name === "monitor") addNote("monitor", frame.text);
          else addUserMessage(frame.text, frame.attachments || [], Boolean(frame.name), turn.seq);
          break;
        case "text": text += frame.delta || ""; sawText = true; break;
        case "thinking": flush(); appendThinking(frame.delta || ""); break;
        case "tool_call":
          flush(); addToolCard(frame.id, frame.name, frame.arguments); break;
        case "tool_result":
          flush(); resolveToolCard(frame.id, frame.name, frame.ok, frame.content || "", frame.attachments || [], frame.diff); break;
        case "final": if (!sawText && frame.content) text = frame.content; break;
        case "usage": recordUsage(frame); break;
        case "timing": recordTiming(frame); break;
        case "todos": {
          flush();
          const { done, total } = todoCounts(frame.todos);
          addTodoCard(frame.todos, total ? t("todo.title", { done, total }) : t("todo.cleared"));
          break;
        }
        case "error": flush(); addNote("error", frame.message); break;
        case "cancelled":
          flush();
          addNote("system", frame.steered ? t("note.steered") : frame.reason || t("note.stopped"));
          break;
        case "plugin_notice": flush(); addPluginNote(frame); break;
        case "notice":
          if (frame.discarded_chars) text = "";
          flush(); addNote(frame.source === "claude_event" ? "monitor" : frame.level === "warning" ? "error" : "system", frame.text); break;
      }
    }
    flush(turn.seq);
  }
  closeReply();
  resetPendingTools();
  if (!turns.length) showEmptyState();
  restoreThreadView(view);
}

// --- switching ---------------------------------------------------------------

function switchSession(id, forkEdit = null) {
  if (id === sessionId) return;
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
    t(external ? "note.session_external" : "note.session_busy"),
    external ? { label: t("app.fork_chat"), run: () => forkCurrentSession(null) } : undefined,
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
    addNote("error", t("sessions.fork_failed"));
    return false;
  }
  if (!response.ok) {
    let message = t("sessions.fork_failed");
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
    addNote("error", t("sessions.fork_bad_json"));
    return false;
  }
  if (!forked.id) {
    addNote("error", t("sessions.fork_no_id"));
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

// Catalog entries by id, so the picker can draw the selected model's mark
// without refetching. Reset on every fill.
let modelsById = new Map();
let defaultWorkspace = "";
let suggestedWorkspace = "";
let historyRequest = 0;

async function fillHomeHistory(model) {
  const field = $("home-history-field");
  const select = $("home-history");
  if (model && select.dataset.model === model.id) return;
  const generation = ++historyRequest;
  select.dataset.model = model?.id || "";
  field.hidden = true;
  select.replaceChildren(new Option(t("newchat.fresh_history"), ""));
  if (!model?.home_workspace) return;
  try {
    const res = await api(`/api/home/sessions?model_id=${encodeURIComponent(model.id)}`);
    if (!res.ok) return;
    const { sessions } = await res.json();
    if (generation !== historyRequest || !sessions.length) return;
    for (const session of sessions) {
      select.add(new Option(t("newchat.copy_history", { title: session.title || session.id.slice(0, 8) }), session.id));
    }
    field.hidden = false;
  } catch { /* Fresh conversations are available while history is offline. */ }
}

function syncModelSelection() {
  const model = modelsById.get($("new-model").value);
  fillHomeHistory(model);
  const workspace = $("new-workspace");
  const nextWorkspace = model?.home_workspace || defaultWorkspace;
  if (!workspace.value || workspace.value === suggestedWorkspace) workspace.value = nextWorkspace;
  suggestedWorkspace = nextWorkspace;
  $("new-model-mark").innerHTML = markFor(model);
  const ask = $("new-autonomy").querySelector('[value="ask"]');
  ask.dataset.i18n = model?.backend === "agy" ? "newchat.agy_default" : "newchat.autonomy_ask";
  ask.textContent = t(ask.dataset.i18n);
}

function fillModels(data) {
  const select = $("new-model");
  const selected = select.value; select.textContent = "";
  modelsById = new Map(data.models.map((m) => [m.id, m]));
  for (const backend of new Set(data.models.map(model => model.backend))) {
    const group = document.createElement("optgroup");
    const label = t(`backend.${backend}`);
    group.label = label === `backend.${backend}` ? backend : label;
    for (const model of data.models.filter((m) => m.backend === backend)) {
      const option = document.createElement("option"); option.value = model.id; option.textContent = model.label;
      group.append(option);
    }
    select.append(group);
  }
  if (selected && data.models.some((m) => m.id === selected)) select.value = selected;
  defaultWorkspace = data.recent_workspaces?.[0] || data.workspace || "";
  syncModelSelection();
  $("recent-workspaces").replaceChildren(...(data.recent_workspaces || []).map((path) => {
    const option = document.createElement("option"); option.value = path; return option;
  }));
}

export async function newChat() {
  historyRequest++;
  $("home-history").dataset.model = "";
  $("home-history").replaceChildren();
  $("home-history-field").hidden = true;
  closeSidebar();
  const dialog = $("new-chat-dialog");
  if (!dialog.open) dialog.showModal();
  $("new-chat-error").textContent = "";
  try {
    const response = await api("/api/models?live=false");
    if (!response.ok) throw new Error(t("app.auth_hint"));
    fillModels(await response.json());
    api("/api/models").then((res) => res.json()).then((data) => {
      if (dialog.open && data.models) fillModels(data);
    }).catch(() => {});
  } catch (error) { $("new-chat-error").textContent = error.message; }
}

$("new-model").addEventListener("change", syncModelSelection);
$("new-chat-cancel").addEventListener("click", () => $("new-chat-dialog").close());
$("new-chat-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = $("new-chat-create"); button.disabled = true;
  try {
    const response = await api("/api/sessions", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model_id: $("new-model").value, workspace: $("new-workspace").value, autonomy: $("new-autonomy").value,
        fork_native_id: $("home-history").value || null }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(typeof data.detail === "string" ? data.detail : t("newchat.failed"));
    $("new-chat-dialog").close();
    switchSession(data.id);
  } catch (error) { $("new-chat-error").textContent = error.message; }
  finally { button.disabled = false; }
});

async function deleteSession(id) {
  let res;
  try {
    res = await api(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
  } catch {
    return;
  }
  if (res.status === 409) {
    addNote("error", t("sessions.delete_open"));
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
