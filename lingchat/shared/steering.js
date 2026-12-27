import { newClientId } from "./delivery.js";

// Only a live LingCore turn accepts a steer. Keep the instruction out of the
// transcript until the server stages it, and never resend it on reconnect.
export function createSteering({ input, send, onChange }) {
  const button = document.createElement("button");
  button.type = "button";
  button.id = "steer";
  button.hidden = true;
  document.getElementById("stop").before(button);
  const status = document.createElement("div");
  status.id = "steer-status";
  status.hidden = true;
  status.setAttribute("role", "status");
  input.closest(".input-shell").before(status);
  const tr = (en, cn) => document.documentElement.lang.startsWith("zh") ? cn : en;
  const pending = new Map(); // Session scoped, memory only.
  let supported = false;
  let session = null;
  let active = null;
  let expected = null;
  let note = "";

  function draft(text) {
    if (input.value === text) return;
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function restore(text) {
    if (!text || input.value === text) return;
    draft(input.value ? text + "\n" + input.value : text);
  }

  function render(running, ready) {
    const item = pending.get(session);
    const disabled = !supported || !running || !ready || !active;
    button.hidden = disabled || !!item;
    button.disabled = disabled || !!item || !input.value.trim() ||
      input.value.length > 30000 || /^\s*\/(status|compact)(?:@\S+)?(?:\s|$)/i.test(input.value);
    button.textContent = tr("Steer", "引导");
    button.title = tr("Send a new instruction when the current step finishes", "当前步骤结束后发送新指令");
    input.readOnly = !!item;
    status.hidden = !item && !note;
    status.textContent = item
      ? item.queued
        ? tr("Queued · Stop to return this instruction to your draft", "指令已排队 · 停止后将退回草稿")
        : tr("Sending instruction…", "正在发送指令…")
      : note;
  }

  function submit() {
    if (button.hidden || button.disabled || !session || pending.has(session)) return;
    const msg = {type: "steer", text: input.value, client_id: newClientId(), turn_id: active};
    if (send(msg)) {
      pending.set(session, msg);
      note = "";
      onChange();
    }
  }

  function settle(item, accepted) {
    pending.delete(session);
    if (accepted) {
      if (input.value === item.text) draft("");
    } else {
      restore(item.text);
    }
  }

  function disconnect() {
    const item = pending.get(session);
    session = active = expected = null;
    supported = false;
    note = "";
    if (item && input.value === item.text) draft("");
    input.readOnly = false;
  }

  function handle(msg) {
    if (msg.type === "hello") {
      session = msg.session;
      supported = msg.can_steer === true;
      active = msg.running && !msg.active_command && msg.turn_id;
      expected = null;
      note = "";
      const item = pending.get(session);
      const waiting = msg.queued_steer;
      if (item && item.client_id !== waiting?.client_id) {
        const seen = msg.last_client_id === item.client_id ||
          msg.recent_client_ids?.includes(item.client_id);
        settle(item, seen);
        if (!seen) note = tr("Check the chat before sending this draft again.", "再次发送草稿前请检查对话。");
      }
      if (waiting && supported) {
        pending.set(session, { ...waiting, queued: true });
        if (!input.value) draft(waiting.text);
      }
    } else if (msg.type === "delivery" && msg.client_id === expected) {
      active = msg.state === "sent" ? msg.client_id : null;
      expected = null;
    } else if (msg.type === "monitor" || msg.type === "edit_accepted") {
      active = msg.turn_id;
    } else if (msg.type === "turn_end" || msg.type === "final" || msg.type === "error") {
      active = null;
      const item = pending.get(session);
      if (item && msg.type === "turn_end") {
        const seen = msg.last_client_id === item.client_id;
        settle(item, seen);
        if (!seen) note = tr("Check the chat before sending this draft again.", "再次发送草稿前请检查对话。");
      }
    } else if (typeof msg.type === "string" && msg.type.startsWith("steer_")) {
      const item = pending.get(session);
      if (msg.type === "steer_started") active = msg.client_id;
      if (item && msg.client_id === item.client_id) {
        if (msg.type === "steer_queued") item.queued = true;
        else if (msg.type === "steer_started" || msg.type === "steer_received") settle(item, true);
        else if (msg.type === "steer_returned" || msg.type === "steer_rejected") {
          settle(item, false);
          note = msg.type === "steer_returned"
            ? tr("Instruction returned to draft.", "指令已退回草稿。")
            : tr("Instruction not sent. Check the current turn before retrying.", "指令未发送。请检查当前回复后重试。");
        }
      }
    } else return;
    onChange();
  }

  input.addEventListener("input", () => {
    if (note) { note = ""; onChange(); }
  });
  button.addEventListener("click", submit);
  return {
    render, handle, submit, disconnect,
    expect(id, text) {
      expected = /^\s*\/(status|compact)(?:@\S+)?(?:\s|$)/i.test(text) ? null : id;
      note = "";
    },
  };
}
