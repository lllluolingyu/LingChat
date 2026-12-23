// One outstanding input per viewer. Never infer acceptance from the socket
// write, a streamed reply, or another turn's receipt.
export function newClientId() {
  // randomUUID is unavailable on plain HTTP origins.
  return Array.from(crypto.getRandomValues(new Uint8Array(16)),
    byte => byte.toString(16).padStart(2, "0")).join("");
}

const labels = {
  sending: "Sending",
  sent: "Sent",
  unconfirmed: "Unconfirmed",
  failed: "Failed",
};
const hints = {
  sending: "Waiting for the server to confirm receipt.",
  sent: "The server accepted this message. You can close this tab.",
  unconfirmed: "Check the conversation after reconnecting before sending again.",
  failed: "The server rejected this message.",
};
const icons = {
  sending: '<circle cx="8" cy="8" r="6"/><path d="M8 4.5V8l2.4 1.4"/>',
  sent: '<path d="m2.8 8.1 3.3 3.3 7.1-7.1"/>',
  unconfirmed: '<path d="M8 1.8 15 14H1Z M8 6v3m0 2.3v.1"/>',
  failed: '<circle cx="8" cy="8" r="6"/><path d="m6 6 4 4m0-4-4 4"/>',
};

export function createDelivery(t) {
  let current = null;

  function paint(el, state) {
    el.dataset.state = state;
    const key = "delivery." + state;
    if (t) el.dataset.i18nTitle = key + "_hint";
    el.title = t ? t(key + "_hint") : hints[state];
    el.innerHTML = '<svg aria-hidden="true" viewBox="0 0 16 16">' + icons[state] + '</svg>';
    const label = document.createElement("span");
    if (t) label.dataset.i18n = key;
    label.textContent = t ? t(key) : labels[state];
    el.appendChild(label);
  }

  function badge() {
    const el = document.createElement("span");
    el.className = "delivery";
    return el;
  }

  function clear() {
    if (current && !current.row) current.el.remove();
    current = null;
  }

  return {
    // Stored messages are already on the server. Keep their receipt visible
    // even when Edit and Fork are hidden during generation.
    decorate(row) {
      const footer = document.createElement("div");
      footer.className = "user-meta";
      const actions = row.querySelector(".user-actions");
      if (actions) footer.appendChild(actions);
      const el = badge();
      paint(el, "sent");
      footer.appendChild(el);
      row.appendChild(footer);
    },
    begin(session, id, row) {
      clear();
      // /status opens a separate dialog and never adds a transcript row.
      const el = row ? row.querySelector(".delivery") : badge();
      if (!row) document.querySelector(".composer-inner").prepend(el);
      el.setAttribute("role", "status");
      paint(el, "sending");
      current = { session, id, el, row };
    },
    receive(id, state) {
      if (!current || current.id !== id || !["sent", "failed"].includes(state)) return false;
      if (!["sending", "unconfirmed"].includes(current.el.dataset.state)) return false;
      paint(current.el, state);
      return state === "sent" && !!current.row;
    },
    interrupt() {
      if (current?.el.dataset.state === "sending") paint(current.el, "unconfirmed");
    },
    reconnect(hello) {
      if (!current || current.session !== hello.session || current.id === null) {
        clear();
        return;
      }
      if (current.id === hello.last_client_id) paint(current.el, "sent");
      // The server replays accepted rows and any active /compact.
      if (current.el.dataset.state === "sent") {
        clear();
        return;
      }
      if (current.row) {
        const thread = document.getElementById("thread");
        thread.querySelector(".empty-state")?.remove();
        thread.appendChild(current.row);
      }
    },
    finish() {
      // A rejected message has no saved row. Keep it and the server's error
      // visible instead of losing both to the normal post-turn reload.
      const failed = current?.el.dataset.state === "failed";
      if (current?.el.dataset.state === "sending") paint(current.el, "unconfirmed");
      clear();
      return failed;
    },
    clear,
  };
}
