// Inbox events never enter chat history or submit a prompt.
export function createHomeInbox(api, emptyLabel, errorLabel) {
  const panel = document.getElementById("home-inbox");
  const entries = panel.querySelector("ol");
  const output = panel.querySelector("output");
  const chinese = () => document.documentElement.lang.startsWith("zh");
  const label = (en, zh) => chinese() ? zh : en;
  const actions = document.createElement("div");
  actions.className = "inbox-actions";
  output.before(actions);
  let source = null;
  let generation = 0;
  let last = null;
  let loading = false;
  let pending = false;

  function badge(count) {
    panel.querySelector("summary").dataset.unread = count > 0 ? String(count) : "";
  }

  function button(title, handler) {
    const node = document.createElement("button");
    node.type = "button";
    node.textContent = title;
    node.addEventListener("click", handler);
    return node;
  }

  function show({ notifications, unread }) {
    badge(unread);
    const signature = JSON.stringify(notifications);
    if (last === signature) return;
    last = signature;
    actions.replaceChildren();
    if (notifications.length && unread !== undefined) {
      actions.append(
        button(label("Read all", "全部已读"), () => refresh({ action: "read_all" })),
        button(label("Clear", "清空"), () => {
          if (confirm(label("Hide all local notifications?", "隐藏所有本地通知？"))) refresh({ action: "clear" });
        }),
      );
    }
    entries.replaceChildren(...notifications.map(({ id, created, body, read_at }) => {
      const item = document.createElement("li");
      const time = document.createElement("time");
      const date = new Date(created * 1000);
      time.dateTime = date.toISOString();
      time.textContent = date.toLocaleString();
      item.append(time, document.createTextNode(body));
      const controls = document.createElement("div");
      controls.className = "inbox-actions";
      if (id && !read_at) {
        item.className = "unread";
        controls.append(button(label("Mark read", "标记已读"), () => refresh({ action: "read", id })));
      }
      controls.append(button(label("Follow up", "带入对话"), () => {
        const input = document.getElementById("input");
        input.value += (input.value ? "\n" : "") +
          label("About this notification ", "关于这条通知 ") + JSON.stringify(body) + "\n";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.focus();
      }));
      item.append(controls);
      return item;
    }));
    output.textContent = notifications.length ? "" : emptyLabel();
  }

  async function refresh(change) {
    if (!source || (!change && document.hidden)) return;
    if (loading && !change) { pending = true; return; }
    const version = ++generation;
    loading = true;
    try {
      const response = await api(source, change ? {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change),
      } : {});
      if (!response.ok) throw new Error();
      const page = await response.json();
      if (version === generation) show(page);
    } catch {
      if (version === generation) {
        last = null;
        output.textContent = errorLabel();
      }
    } finally {
      if (version === generation) {
        loading = false;
        if (pending) { pending = false; refresh(); }
      }
    }
  }

  panel.addEventListener("toggle", () => { if (panel.open) refresh(); });
  document.addEventListener("visibilitychange", () => refresh());
  setInterval(() => { if (panel.open) refresh(); }, 30000);
  function select(url) {
    if (source !== url) {
      generation++;
      source = url;
      last = null;
      pending = loading = false;
      entries.replaceChildren();
      actions.replaceChildren();
      output.textContent = "";
      panel.hidden = !url;
      badge(0);
    }
    if (url) refresh();
  }
  select.update = (count) => {
    if (!source) return;
    badge(count);
    if (panel.open || loading) refresh();
  };
  return select;
}
