/* Adapted from LingChat; Copyright LingChat contributors; Apache-2.0. */
// AgentGUI browser client — composition root.
//
// Wires the modules together and owns what's left: the protocol dispatch
// (handle() routes agentgui protocol frames to the thread
// view), the composer with its attachment tray, the theme toggle, and boot.
// Plain ES modules, no build step: the browser loads this file directly.

import { createSteering } from "/shared/steering.js";
import { createModelPicker } from "/shared/model-picker.js";
import { createAttachmentQueue } from "/shared/attachments.js";
import { newClientId } from "/shared/delivery.js";
import { createCommandMenu } from "/shared/command-menu.js";
import { createStatusCard } from "/shared/status-card.js";
import { createHomeInbox } from "/shared/home-inbox.js";
import {
  LANG_NAMES,
  apply as applyI18n,
  nextLang,
  onLangChange,
  setLang,
  t,
} from "./i18n.js";
import {
  api,
  connect,
  initConnection,
  refreshStatusLabel,
  resetConfirms,
  showConfirm,
  showGrants,
  socketOpen,
  suspendReconnect,
  wsSend,
} from "./connection.js";
import {
  adoptSession,
  forkCurrentSession,
  getSessionId,
  loadThread,
  newChat,
  refreshChatTitle,
  refreshSessions,
  renderSnapshot,
  setChatTitle,
  showBusySession,
  takePendingForkEdit,
} from "./sessions.js";
import {
  abandonStreaming,
  addNote,
  addPluginNote,
  addToolCard,
  addUserMessage,
  delivery,
  appendAgentText,
  attachmentLabel,
  clearThread,
  compactNote,
  discardAgentMessage,
  finalizeAgentMessage,
  hideTyping,
  isStreaming,
  resolveToolCard,
  setAgentIdentity,
  setAttachmentDownloadHandler,
  setCapabilities,
  appendThinking,
  recordTiming,
  recordUsage,
  showTyping,
  stickToBottom,
  addAgentMarkdown,
  cancelPendingTools,
  removeStreamingMessage,
  setEditHandler,
  settleEdit,
  setForkHandler,
  addTodoCard,
  todoCounts,
} from "./thread.js";

function todoTitle(todos) {
  const { done, total } = todoCounts(todos);
  return total ? t("todo.title", { done, total }) : t("todo.cleared");
}

const $ = (id) => document.getElementById(id);
const selectInbox = createHomeInbox(api, () => t("app.inbox_empty"), () => t("app.inbox_failed"));

const formEl = $("composer");
const inputEl = $("input");
const sendEl = $("send");
const stopEl = $("stop");
const attachEl = $("attach");
const fileInputEl = $("file-input");
const attachmentTrayEl = $("attachment-tray");
const agentChip = $("agent-chip");
const newChatEl = $("new-chat");
const themeToggle = $("theme-toggle");
const themeLabel = $("theme-label");
const langToggle = $("lang-toggle");
const langLabel = $("lang-label");

// Focusing the input pops the on-screen keyboard on touch devices — only
// auto-focus where a hardware pointer/keyboard is the norm.
const autoFocus = matchMedia("(hover: hover)").matches;
const focusInput = () => {
  if (autoFocus) inputEl.focus();
};

let connected = false;
let turnActive = false;
let transcriptSyncing = false;
let transcriptSyncGeneration = 0;
let commandNote = null;
let forkActive = false;
let currentCapabilities = {};
// The last "hello", kept so a language change can relabel the chrome it set
// without waiting for a reconnect.
let identity = null;
let busySession = null;

let limits = {
  max_attachments: 8,
  image_max_bytes: 5 * 1024 * 1024,
  file_max_bytes: 10 * 1024 * 1024,
  total_max_bytes: 20 * 1024 * 1024,
};

function updateLimits(incoming) {
  if (!incoming || typeof incoming !== "object") return;
  for (const key of Object.keys(limits)) {
    const value = Number(incoming[key]);
    if (Number.isSafeInteger(value) && value > 0) limits[key] = value;
  }
}

// --- event stream -----------------------------------------------------------

function setTurnActive(active) {
  turnActive = active;
  document.body.classList.toggle("turn-active", active);
  sendEl.hidden = active;
  stopEl.hidden = !active;
  stopEl.disabled = !connected;
  attachEl.disabled = active || transcriptSyncing || !connected;
  updateSendState();
}

function reloadTranscript(note = null) {
  const generation = ++transcriptSyncGeneration;
  transcriptSyncing = true;
  setTurnActive(false);
  return loadThread()
    .then((current) => {
      if (current && generation === transcriptSyncGeneration && note) {
        addNote(note.kind, note.text);
      }
    })
    .finally(() => {
      if (generation !== transcriptSyncGeneration) return;
      transcriptSyncing = false;
      attachEl.disabled = !connected;
      updateSendState();
    });
}

// --- slash-command menu -----------------------------------------------------
const steering = createSteering({ input: inputEl, send: wsSend, onChange: updateSendState });
const modelPicker = createModelPicker({
  send: wsSend,
  onChange: updateSendState,
  onError: (message) => addNote("error", message),
});
const statusCard = createStatusCard(focusInput);
const commands = createCommandMenu({
  inputEl,
  formEl,
  onSubmit: send,
  onChange() {
    autosize();
    updateSendState();
  },
  t,
});

function handle(msg) {
  steering.handle(msg);
  switch (msg.type) {
    case "home_inbox":
      selectInbox.update(msg.unread);
      break;
    case "steer_started":
    case "monitor":
      if (msg.type === "steer_started") { resetConfirms(); delivery.clear(); }
      transcriptSyncGeneration++;
      transcriptSyncing = false;
      renderSnapshot(msg.history || {});
      setTurnActive(msg.running !== false);
      if (msg.running !== false) showTyping();
      else hideTyping();
      break;
    case "model_setup":
      transcriptSyncGeneration++;
      transcriptSyncing = false;
      setTurnActive(false);
      agentChip.hidden = true;
      commands.setCommands([]);
      statusCard.reset([]);
      selectInbox(null);
      modelPicker.setup(msg);
      break;
    case "model_state":
      modelPicker.update(msg.picker, msg.error);
      if (identity && msg.picker) {
        identity.picker = msg.picker;
        const name = identity.agent || identity.backend || t("thread.the_agent");
        setAgentIdentity(name, msg.picker.model, identity.backend);
      }
      updateSendState();
      break;
    case "command_grants":
      showGrants(msg.count);
      break;
    case "hello": {
      showGrants(msg.command_grants);
      $("temporary-history").hidden = !msg.temporary;
      connected = true;
      modelPicker.update(msg.picker);
      commandNote = null;
      selectInbox(msg.home_inbox ? `/api/sessions/${encodeURIComponent(msg.session)}/home/inbox` : null);
      updateLimits(msg.limits);
      commands.setCommands(msg.commands);
      statusCard.reset(msg.commands);
      identity = msg;
      busySession = null;
      const agentName = msg.agent || msg.backend || t("thread.the_agent");
      setAgentIdentity(agentName, msg.picker?.model || msg.model || "", msg.backend || "");
      currentCapabilities = msg.capabilities || {};
      setCapabilities(currentCapabilities);
      $("fork-chat").hidden = !currentCapabilities.fork;
      fileInputEl.accept = currentCapabilities.files ? "" : "image/png,image/jpeg,image/gif,image/webp";
      attachEl.hidden = !currentCapabilities.images && !currentCapabilities.files;
      agentChip.textContent = `${msg.model} · ${msg.backend === "agy" && msg.autonomy === "ask" ? "default" : msg.autonomy}`;
      agentChip.title = t("thread.workspace", { path: msg.workspace });
      agentChip.hidden = false;
      inputEl.placeholder = t("composer.placeholder_named", { name: agentName });
      adoptSession(msg.session || null); // server is authoritative
      attachments.reset();
      clearThread();
      setChatTitle(msg.title || "");

      // The server snapshots history and the active stream in one handshake.
      // Rendering it synchronously avoids a history fetch erasing new deltas.
      transcriptSyncGeneration++;
      transcriptSyncing = false;
      resetConfirms();
      renderSnapshot(msg.history || {});
      if (msg.active_command === "/compact") addUserMessage("/compact");
      delivery.reconnect(msg);
      setTurnActive(Boolean(msg.running));
      if (msg.running) showTyping();
      for (const event of msg.replay || []) handle(event);
      for (const approval of msg.approvals || []) handle(approval);
      refreshSessions();
      {
        const pending = takePendingForkEdit(msg.session);
        if (!pending || msg.running) break;
        if (!wsSend({ type: "edit", seq: pending.seq, text: pending.text })) {
          addNote("error", t("note.fork_regen_failed"));
          return;
        }

        setTurnActive(true);
        showTyping();
      }
      break;
    }
    case "delivery":
      if (delivery.receive(msg.client_id, msg.state)) showTyping();
      break;
    case "turn_busy":
      addNote("error", t("note.turn_busy"));
      break;
    case "session_busy":
      if (msg.session !== getSessionId()) break;
      suspendReconnect();
      transcriptSyncGeneration++;
      transcriptSyncing = false;
      setTurnActive(false);
      selectInbox(null);
      agentChip.hidden = true;
      modelPicker.update(null);
      identity = null;
      busySession = msg;
      setAgentIdentity("", "");
      inputEl.placeholder = t("composer.placeholder");
      commands.setCommands([]);
      statusCard.reset([]);
      currentCapabilities = {};
      setCapabilities({edit_regenerate: false, fork: false, fork_at_message: false});
      $("fork-chat").hidden = true;
      showBusySession(msg.session, msg.external);
      break;
    case "text":
      appendAgentText(msg.delta ?? msg.text ?? "");
      break;
    case "thinking":
      appendThinking(msg.delta || "");
      break;
    case "tool_call":
      finalizeAgentMessage();
      hideTyping();
      addToolCard(msg.id, msg.name, msg.arguments);
      break;
    case "tool_result":
      resolveToolCard(msg.id, msg.name, msg.ok, msg.content, msg.attachments || [], msg.diff);
      showTyping(); // the model is reading the result
      break;
    case "plugin_notice":
      addPluginNote(msg);
      break;
    case "skill":
      addNote("skill", t(msg.active ? "note.skill_on" : "note.skill_off", { name: msg.name }));
      break;
    case "todos":
      addTodoCard(msg.todos, todoTitle(msg.todos));
      break;
    case "compact":
      finalizeAgentMessage();
      addNote("compact", compactNote(msg));
      showTyping();
      break;
    case "stream_retry":
      // The in-flight reply was lost mid-stream; whatever the current
      // bubble holds is void and will be regenerated (possibly differently).
      if (isStreaming() && msg.discarded_chars) discardAgentMessage();
      else abandonStreaming();
      addNote(
        "retry",
        t("note.retry", {
          reason: msg.reason,
          attempt: msg.attempt,
          max: msg.max_attempts,
        }),
      );
      showTyping();
      break;
    case "approval":
      hideTyping();
      showConfirm(msg);
      break;
    case "cancelled":
      removeStreamingMessage();
      cancelPendingTools();
      resetConfirms();
      hideTyping();
      addNote("system", msg.steered ? t("note.steered") : msg.reason || t("note.stopped"));
      break;
    case "edit_accepted":
      settleEdit();
      delivery.receive(null, "sent");
      showTyping();
      break;
    case "edit_rejected": {
      delivery.clear();
      hideTyping();
      const message = msg.message || t("note.edit_failed");
      if (settleEdit(message)) setTurnActive(false);
      else reloadTranscript({ kind: "error", text: message }); // Fork regeneration.
      break;
    }
    case "stop_ignored":
      resetConfirms();
      hideTyping();
      reloadTranscript();
      break;
    case "final":
      if (statusCard.accept(msg)) {
        hideTyping();
        break;
      }
      if (msg.command) {
        commandNote = { kind: "control", text: msg.content ?? msg.text };
        hideTyping();
        break;
      }
      // Streamed text already rendered; ensure a bubble exists if Final
      // arrived without prior deltas.
      if (isStreaming()) finalizeAgentMessage(msg.content ?? msg.text ?? undefined);
      else if (msg.content || msg.text) addAgentMarkdown(msg.content ?? msg.text);
      hideTyping();
      break;
    case "turn_end":
      finalizeAgentMessage();
      hideTyping();
      setTurnActive(false);
      const rejected = delivery.finish(msg.last_client_id);
      if (statusCard.finish() || rejected) break;
      resetConfirms();
      reloadTranscript(commandNote);
      commandNote = null;
      break;
    case "error":
      if (isStreaming()) finalizeAgentMessage(msg.partial_content);
      else if (msg.partial_content) addAgentMarkdown(msg.partial_content);
      hideTyping();
      addNote("error", msg.message);
      break;
    case "notice":
      if (msg.discarded_chars && isStreaming()) discardAgentMessage();
      addNote(msg.source === "claude_event" ? "monitor" : msg.level === "warning" ? "error" : "system", msg.text || "");
      break;
    case "usage":
      recordUsage(msg);
      break;
    case "timing":
      recordTiming(msg);
      break;
  }
}

// --- composer ----------------------------------------------------------------

function updateSendState() {
  steering.render(turnActive, connected && !transcriptSyncing && !modelPicker.pending && !attachments.items.length);
  modelPicker.lock(!connected || turnActive || transcriptSyncing);
  sendEl.disabled =
    modelPicker.pending ||
    turnActive ||
    transcriptSyncing ||
    attachments.busy ||
    !connected ||
    (!inputEl.value.trim() && !attachments.items.length);
  stopEl.disabled = !turnActive || !connected;
}

const attachments = createAttachmentQueue({
  getLimits: () => limits,
  getCapabilities: () => currentCapabilities,
  t,
  onChange() {
    renderAttachmentTray();
    updateSendState();
  },
  onError: (message) => addNote("error", message),
});

function addFiles(files) {
  if (turnActive || transcriptSyncing || !connected) return;
  return attachments.add(files);
}

function renderAttachmentTray() {
  attachmentTrayEl.textContent = "";
  attachmentTrayEl.hidden = !attachments.items.length;
  attachments.items.forEach((attachment, index) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "attachment-chip";
    chip.title = t("composer.remove_attachment", { type: attachment.media_type || t("composer.unknown_media_type") });
    const icons = { image: "🖼", file: "📄", text: "📝", binary: "📦" };
    chip.textContent = `${icons[attachment.kind] || "📦"} ${attachmentLabel(attachment)} ×`;
    chip.addEventListener("click", () => {
      attachments.remove(index);
    });
    attachmentTrayEl.appendChild(chip);
  });
}

function send() {
  if (!connected || modelPicker.pending) return;
  if (turnActive) return steering.submit();
  const text = inputEl.value;
  if (
    turnActive ||
    transcriptSyncing ||
    attachments.busy ||
    (!text.trim() && !attachments.items.length) ||
    !socketOpen()
  ) return;
  const batch = attachments.items;
  const client_id = newClientId();
  if (!wsSend({ type: "user", client_id, text, attachments: batch })) return;
  steering.expect(client_id, text);

  const checking = statusCard.begin(text);
  const row = checking ? null : addUserMessage(text, batch);
  delivery.begin(getSessionId(), client_id, row);
  if (!checking) {
    finalizeAgentMessage();
    stickToBottom();
  }
  inputEl.value = "";
  commands.update();
  attachments.reset();
  autosize();
  updateSendState();
  setTurnActive(true);
}

stopEl.addEventListener("click", () => {
  if (!turnActive || !wsSend({ type: "stop" })) return;
  stopEl.disabled = true;
});

setEditHandler((seq, text, row) => {
  if (turnActive || transcriptSyncing || attachments.busy || !socketOpen()) return false;
  if (!wsSend({ type: "edit", seq, text })) return false;
  delivery.begin(getSessionId(), null, row);

  setTurnActive(true);
  return true;
});

setForkHandler(async (seq, regenerateText = undefined) => {
  if (turnActive || transcriptSyncing || forkActive || !socketOpen()) return false;
  forkActive = true;
  try {
    return await forkCurrentSession(seq, regenerateText);
  } finally {
    forkActive = false;
  }
});

setAttachmentDownloadHandler(async (seq, index, name) => {
  const session = getSessionId();
  if (!session) throw new Error(t("thread.no_session"));
  const response = await api(
    `/api/sessions/${encodeURIComponent(session)}/messages/${seq}/attachments/${index}`,
  );
  if (!response.ok) throw new Error(t("thread.attachment_download_failed"));
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name || "attachment";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
});

formEl.addEventListener("submit", (e) => {
  e.preventDefault();
  send();
});

inputEl.addEventListener("keydown", (e) => {
  if (commands.handleKeydown(e)) return;
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
});

function autosize() {
  inputEl.style.height = "auto";
  inputEl.style.height = Math.min(inputEl.scrollHeight, 200) + "px";
}
inputEl.addEventListener("input", () => {
  autosize();
  updateSendState();
});

attachEl.addEventListener("click", () => fileInputEl.click());
fileInputEl.addEventListener("change", () => {
  addFiles(fileInputEl.files || []);
  fileInputEl.value = "";
});
inputEl.addEventListener("paste", (e) => {
  const files = Array.from(e.clipboardData?.files || []);
  if (files.length) addFiles(files);
});

// --- theme ---------------------------------------------------------------------

function syncThemeLabel() {
  const light = document.documentElement.dataset.theme === "light";
  themeLabel.textContent = t(light ? "app.theme_light" : "app.theme_dark");
}

themeToggle.addEventListener("click", () => {
  const toLight = document.documentElement.dataset.theme !== "light";
  if (toLight) document.documentElement.dataset.theme = "light";
  else delete document.documentElement.dataset.theme;
  try {
    localStorage.setItem("agentgui-theme", toLight ? "light" : "dark");
  } catch { /* private mode — theme just won't persist */ }
  syncThemeLabel();
});

// --- language ------------------------------------------------------------------

// The button offers the language it would switch to, so its own label never
// needs translating.
function syncLangLabel() {
  langLabel.textContent = LANG_NAMES[nextLang()];
}

langToggle.addEventListener("click", () => setLang(nextLang()));

// A language change repaints everything already on screen. The static markup is
// handled by the data-i18n pass; the rest is chrome this module built itself,
// plus the transcript, whose tool and note labels were rendered in the old
// language and are cheapest to get right by replaying it.
onLangChange(() => {
  modelPicker.render();
  updateSendState();
  applyI18n();
  syncThemeLabel();
  syncLangLabel();
  refreshStatusLabel();
  refreshChatTitle();
  refreshSessions();
  if (identity) {
    const agentName = identity.agent || identity.backend || t("thread.the_agent");
    setAgentIdentity(agentName, identity.picker?.model || identity.model || "", identity.backend || "");
    agentChip.title = t("thread.workspace", { path: identity.workspace });
    inputEl.placeholder = t("composer.placeholder_named", { name: agentName });
  } else {
    inputEl.placeholder = t("composer.placeholder");
  }
  commands.render();
  renderAttachmentTray();
  if (busySession && busySession.session === getSessionId()) {
    showBusySession(busySession.session, busySession.external);
  } else if (connected && !turnActive && !transcriptSyncing) reloadTranscript();
});

// --- boot -------------------------------------------------------------------------

newChatEl.addEventListener("click", () => {
  newChat();
  focusInput();
});

initConnection({
  getSession: getSessionId,
  onMessage: handle,
  onConnectedChange: (c) => {
    // A transport can open before the selected model is ready.
    if (!c) { connected = false; steering.disconnect(); }
    if (!c) modelPicker.update(null);
    if (!c) delivery.interrupt();
    if (!c) selectInbox(null);
    if (!c) attachments.reset();
    if (!c) { setTurnActive(false); resetConfirms(); }
    stopEl.disabled = !c || !turnActive;
    attachEl.disabled = !connected || turnActive || transcriptSyncing;
    updateSendState();
  },
  focusInput,
});

applyI18n();
syncThemeLabel();
syncLangLabel();
if (getSessionId()) connect();
else newChat();
refreshSessions();
focusInput();

$("fork-chat").addEventListener("click", async () => {
  if (turnActive || forkActive || transcriptSyncing) return;
  forkActive = true;
  try { await forkCurrentSession(null); } finally { forkActive = false; }
});
$("doctor-open").addEventListener("click", async () => {
  const dialog = $("doctor-dialog"); dialog.showModal();
  const results = $("doctor-results"); results.textContent = t("app.doctor_running");
  try {
    const response = await api("/api/doctor");
    if (!response.ok) throw new Error(t("app.auth_hint"));
    const data = await response.json(); results.textContent = "";
    for (const check of data.checks) {
      const item = document.createElement("p");
      item.textContent = `${check.ok ? "✓" : "⚠"} ${check.name}: ${check.detail}`;
      results.append(item);
    }
  } catch (error) { results.textContent = error.message; }
});
$("doctor-close").addEventListener("click", () => $("doctor-dialog").close());
