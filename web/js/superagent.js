// Authenticated needs-person view. Outside text is inserted only as text nodes.
export function installSuperagentPanel(api) {
  const panel = document.getElementById("needs-person");
  if (!panel) return;
  let pending = false;
  async function refresh() {
    if (pending || document.hidden) return;
    pending = true;
    try {
      const response = await api("/api/superagent");
      if (!response.ok) return;
      const data = await response.json();
      panel.hidden = !data.enabled;
      if (!data.enabled) return;
      const tickets = data.tickets.filter((t) => t.question || t.awaiting_approval);
      const title = panel.querySelector("summary");
      title.textContent = `Needs a person (${tickets.length})`;
      const body = panel.querySelector(".ticket-list");
      // Keep an in-progress human reply intact during refresh.
      if (body.contains(document.activeElement)) return;
      body.replaceChildren();
      for (const ticket of tickets) {
        const card = document.createElement("article");
        const name = document.createElement("strong");
        name.textContent = `${ticket.name} · ${ticket.source}`;
        card.append(name);
        const question = document.createElement("p");
        question.textContent = ticket.question || "Approval required";
        card.append(question);
        const status = document.createElement("p");
        status.setAttribute("role", "status");
        async function act(action) {
          status.textContent = "Sending…";
          try {
            const response = await api(`/api/superagent/tickets/${encodeURIComponent(ticket.id)}`, {
              method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(action),
            });
            if (!response.ok) {
              const detail = await response.json();
              throw new Error(detail.detail || "Action failed");
            }
            status.textContent = "Recorded";
            await refresh();
          } catch (error) { status.textContent = error.message; }
        }
        for (const approval of ticket.approvals || []) {
          const tools = document.createElement("p");
          tools.textContent = `Requested tools: ${approval.tools.join(", ")}`;
          card.append(tools);
          for (const kind of ["approve", "deny"]) {
            const button = document.createElement("button");
            button.type = "button";
            button.textContent = kind === "approve" ? "Approve these tools" : "Deny";
            button.disabled = !data.can_act;
            button.addEventListener("click", () => act({ kind, token: approval.token }));
            card.append(button);
          }
        }
        if (ticket.question && data.can_act) {
          const input = document.createElement("textarea");
          input.maxLength = 20000;
          input.setAttribute("aria-label", `Reply to ${ticket.name}`);
          const button = document.createElement("button");
          button.type = "button";
          button.textContent = "Reply";
          button.addEventListener("click", () => act({ kind: "reply", text: input.value }));
          card.append(input, button);
        }
        card.append(status);
        body.append(card);
      }
      if (!tickets.length) body.textContent = "No tickets are waiting for you.";
      for (const error of data.health?.errors || []) {
        const note = document.createElement("p");
        note.textContent = `${error.kind}: ${error.failures} delivery failures`;
        body.append(note);
      }
    } finally { pending = false; }
  }
  refresh().catch(() => {});
  setInterval(() => refresh().catch(() => {}), 10000);
}

export function renderRunProgress(message) {
  const id = `run-progress-${message.id}`;
  let row = document.getElementById(id);
  if (!row) {
    row = document.createElement("p");
    row.id = id;
    row.className = "run-progress";
    row.setAttribute("role", "status");
    document.getElementById("thread").append(row);
  }
  const p = message.payload;
  row.textContent = `${p.phase || p.latest || "Workflow"} · ${p.done || 0}/${p.total || 0} workers · ${p.status || ""} · workers ${p.reported_tokens || 0} tokens`;
}
