import { installSuperagentPanel, renderRunProgress } from "./superagent.js";
import { installDevices } from "./devices.js";
import { installHealth } from "./health.js";
// LingChat browser client — composition root.
//
// Wires the modules together and owns what's left: the protocol dispatch
// (handle() routes lingchat/server.py:_event_to_msg messages to the thread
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
  api,
  connect,
  initConnection,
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
  isRedundantPluginNote,
  isStreaming,
  resolveToolCard,
  setAgentIdentity,
  setAttachmentDownloadHandler,
  showTyping,
  stickToBottom,
  addAgentMarkdown,
  cancelPendingTools,
  removeStreamingMessage,
  setEditHandler,
  settleEdit,
  setForkHandler,
  addTodoCard,
  recordTiming,
  recordUsage,
  todoCounts,
} from "./thread.js";

const $ = (id) => document.getElementById(id);
const configureDevices = installDevices(api);
const selectInbox = createHomeInbox(api, () => "No local notifications yet.", () => "Could not load notifications.");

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

// Focusing the input pops the on-screen keyboard on touch devices — only
// auto-focus where a hardware pointer/keyboard is the norm.
const autoFocus = matchMedia("(hover: hover)").matches;
const focusInput = () => {
  if (autoFocus) inputEl.focus();
};

let connected = false;
let activeProfile = "";
let turnActive = false;
let transcriptSyncing = false;
let transcriptSyncGeneration = 0;
// Notes re-added after the post-turn transcript reload: history replays
// neither stop/error notes nor transient plugin notices.
let pendingTurnNotes = [];
let forkActive = false;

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

function reloadTranscript(notes = []) {
  const generation = ++transcriptSyncGeneration;
  transcriptSyncing = true;
  setTurnActive(false);
  return loadThread()
    .then((current) => {
      if (!current || generation !== transcriptSyncGeneration) return;
      for (const note of [notes].flat()) {
        if (note.plugin) addPluginNote(note.plugin);
        else addNote(note.kind, note.text);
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
      pendingTurnNotes = [];
      renderSnapshot(msg.history || {});
      setTurnActive(true);
      showTyping();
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
      if (msg.picker) {
        setAgentIdentity(activeProfile, msg.picker.model);
        agentChip.textContent = activeProfile + " · " + msg.picker.model;
      }
      updateSendState();
      break;
    case "command_grants":
      showGrants(msg.count);
      break;
    case "hello": {
      showGrants(msg.command_grants);
      connected = true;
      modelPicker.update(msg.picker);
      selectInbox(msg.home_inbox ? "/api/home/inbox" : null);
      updateLimits(msg.limits);
      commands.setCommands(msg.commands);
      statusCard.reset(msg.commands);
      const agentName = msg.agent || "the agent";
      activeProfile = agentName;
      setAgentIdentity(agentName, msg.picker?.model || msg.model || "");
      agentChip.textContent = `${msg.agent} · ${msg.model}`;
      agentChip.title = `Workspace: ${msg.workspace}`;
      agentChip.hidden = false;
      inputEl.placeholder = `Message ${agentName}…`;
      adoptSession(msg.session || null); // server is authoritative
      attachments.reset();
      clearThread();
      setChatTitle(msg.title || "");
      pendingTurnNotes = [];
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
          addNote("error", "The fork was created, but regeneration could not start.");
          return;
        }
        pendingTurnNotes = [];
        setTurnActive(true);
        showTyping();
      }
      break;
    }
    case "delivery":
      if (delivery.receive(msg.client_id, msg.state)) showTyping();
      break;
    case "turn_busy":
      addNote("error", "A turn is already running. Stop it before sending another message.");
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
      setAgentIdentity("", "");
      inputEl.placeholder = "Message the agent…";
      commands.setCommands([]);
      statusCard.reset([]);
      showBusySession(msg.session, msg.external);
      break;
    case "text":
      appendAgentText(msg.text);
      break;
    case "tool_call":
      finalizeAgentMessage();
      hideTyping();
      addToolCard(msg.id, msg.name, msg.arguments);
      break;
    case "tool_progress":
      renderRunProgress(msg);
      break;
    case "delegated_usage":
      addNote("usage", `Workers: ${msg.records.reduce((n, r) => n + r.usage.input_tokens + r.usage.output_tokens, 0)} tokens`);
      break;
    case "tool_result":
      resolveToolCard(msg.id, msg.name, msg.ok, msg.content, msg.attachments || []);
      showTyping(); // the model is reading the result
      break;
    case "plugin_notice":
      addPluginNote(msg);
      if (!isRedundantPluginNote(msg)) pendingTurnNotes.push({ plugin: msg });
      break;
    case "skill":
      addNote("skill", `Skill ${msg.active ? "activated" : "deactivated"}: ${msg.name}`);
      break;
    case "todos": {
      const { done, total } = todoCounts(msg.todos);
      addTodoCard(msg.todos, total ? `Todos ${done}/${total}` : "Todo list cleared");
      break;
    }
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
      addNote("retry", `${msg.reason}; retrying (${msg.attempt}/${msg.max_attempts})`);
      showTyping();
      break;
    case "confirm":
      hideTyping();
      showConfirm(msg.command, msg.id, msg.allowlist_pattern, msg.runner, msg.kind, msg.network);
      break;
    case "shell_allowlist":
      if (msg.added && msg.pattern) {
        addNote("system", `Allowed ${msg.pattern} for the rest of this session.`);
      } else if (msg.pattern) {
        addNote("system", `${msg.pattern} was already allowed for this session.`);
      } else {
        addNote("system", "That command can't be added to a session allowlist.");
      }
      break;
    case "cancelled":
      removeStreamingMessage();
      cancelPendingTools();
      resetConfirms();
      hideTyping();
      {
        const note = { kind: "system", text: msg.reason || "Stopped by user" };
        pendingTurnNotes.push(note);
        addNote(note.kind, note.text);
      }
      break;
    case "edit_accepted":
      settleEdit();
      delivery.receive(null, "sent");
      showTyping();
      break;
    case "edit_rejected": {
      delivery.clear();
      hideTyping();
      const message = msg.message || "The message could not be edited.";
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
        pendingTurnNotes.push({ kind: "control", text: msg.text });
        hideTyping();
        break;
      }
      // Streamed text already rendered; ensure a bubble exists if Final
      // arrived without prior deltas.
      if (isStreaming()) finalizeAgentMessage(msg.text || undefined);
      else if (msg.text) addAgentMarkdown(msg.text);
      hideTyping();
      break;
    case "turn_end":
      finalizeAgentMessage();
      hideTyping();
      setTurnActive(false);
      const rejected = delivery.finish(msg.last_client_id);
      if (statusCard.finish() || rejected) break;
      {
        const notes = pendingTurnNotes;
        pendingTurnNotes = [];
        reloadTranscript(notes);
      }
      break;
    case "error":
      if (isStreaming()) finalizeAgentMessage(msg.partial_content);
      else if (msg.partial_content) addAgentMarkdown(msg.partial_content);
      hideTyping();
      addNote("error", msg.message);
      if (!msg.finish_reason) pendingTurnNotes.push({ kind: "error", text: msg.message });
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
    chip.title = `${attachment.media_type || "unknown media type"} · Remove attachment`;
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
  pendingTurnNotes = [];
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
  pendingTurnNotes = [];
  setTurnActive(true);
  return true;
});

setForkHandler(async (seq, regenerateText = undefined) => {
  if (turnActive || transcriptSyncing || forkActive || !socketOpen()) return false;
  forkActive = true;
  try {
    const forked = await forkCurrentSession(seq, regenerateText);
    if (forked) pendingTurnNotes = [];
    return forked;
  } finally {
    forkActive = false;
  }
});

setAttachmentDownloadHandler(async (seq, index, name) => {
  const session = getSessionId();
  if (!session) throw new Error("No stored session is active");
  const response = await api(
    `/api/sessions/${encodeURIComponent(session)}/messages/${seq}/attachments/${index}`,
  );
  if (!response.ok) throw new Error("Attachment download failed");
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
  themeLabel.textContent = light ? "Light theme" : "Dark theme";
}

themeToggle.addEventListener("click", () => {
  const toLight = document.documentElement.dataset.theme !== "light";
  if (toLight) document.documentElement.dataset.theme = "light";
  else delete document.documentElement.dataset.theme;
  try {
    localStorage.setItem("lingchat-theme", toLight ? "light" : "dark");
  } catch { /* private mode — theme just won't persist */ }
  syncThemeLabel();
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
    if (!c) attachments.reset();
    stopEl.disabled = !c || !turnActive;
    attachEl.disabled = !connected || turnActive || transcriptSyncing;
    updateSendState();
  },
  focusInput,
});

syncThemeLabel();
connect();
refreshSessions().then((data) => {
  configureDevices(data);
  if (data?.home_enabled) installHealth(api);
});
focusInput();

installSuperagentPanel(api);
