// Shared Home runs on the computer. Never cache a successful probe across a disconnection.
const title = (value) => value ? value.replaceAll("_", " ").replace(/^./, (s) => s.toUpperCase()) : "Unknown";
const clock = (date) => date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function lastScan(value) {
  if (!value) return "Unknown";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "Unknown";
  return date.toDateString() === new Date().toDateString() ? clock(date) : date.toLocaleString();
}

export function healthRows(data) {
  return [
    ["Server", title(data.server)],
    ["Scheduler", title(data.scheduler)],
    ["Last scan", lastScan(data.last_scan)],
    ["Relay", title(data.relay)],
    ["Model setup", title(data.model)],
    ["Home database", title(data.database)],
    ["Chat database", title(data.sessions)],
    ["Active turns", data.active_turns],
    ["Active deliveries", data.active_deliveries],
    ["Pending", data.pending_notifications],
    ["After failure", data.pending_after_failure],
    ["Paused", data.paused_deliveries],
  ];
}

export function healthNote(data) {
  if (data.scheduler !== "healthy") return "Check the Home scheduler. Reminders may be delayed.";
  if (data.paused_deliveries) return "Delivery paused. Check the destination before retrying on the computer.";
  if (data.pending_after_failure) return "Some notifications are waiting for another delivery attempt.";
  if (data.relay !== "disabled" && data.relay !== "online") return "The mobile relay is unavailable. Home will retry.";
  if (data.model !== "ready") return "Check the default model on this computer.";
  if (data.status !== "healthy") return "Check database access on this computer.";
  return "";
}

export function installHealth(api) {
  const root = document.getElementById("home-health");
  const label = root.querySelector("output");
  const list = root.querySelector("dl");
  const note = root.querySelector("p");
  const updated = root.querySelector("time");
  const button = root.querySelector("button");
  let timer;
  let pending;
  root.hidden = false;

  function show(data) {
    root.dataset.state = data?.status || "unknown";
    label.textContent = data ? title(data.status) : "Unavailable";
    note.textContent = data ? healthNote(data) : "Cannot reach Home. Check the server or reopen LingChat.";
    note.hidden = !note.textContent;
    list.replaceChildren();
    if (data) {
      for (const [key, value] of healthRows(data)) {
        const term = document.createElement("dt");
        const detail = document.createElement("dd");
        term.textContent = key;
        detail.textContent = value ?? "Unknown";
        list.append(term, detail);
      }
    }
    updated.textContent = (data ? "Checked " : "Tried ") + clock(new Date());
  }

  async function refresh() {
    clearTimeout(timer);
    if (document.hidden || pending) return;
    const controller = new AbortController();
    pending = controller;
    button.disabled = true;
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await api("/api/home/health", { signal: controller.signal, cache: "no-store" });
      if (!response.ok) throw new Error();
      show(await response.json());
    } catch {
      show(null);
    } finally {
      clearTimeout(timeout);
      pending = null;
      button.disabled = false;
      if (!document.hidden) timer = setTimeout(refresh, 30000);
    }
  }
  button.addEventListener("click", refresh);
  root.addEventListener("toggle", () => { if (root.open) refresh(); });
  document.addEventListener("visibilitychange", refresh);
  window.addEventListener("online", refresh);
  refresh();
}
