// Display notifications already delivered to this profile's local route.
export function createHomeInbox(api, emptyLabel, errorLabel) {
  const panel = document.getElementById("home-inbox");
  const entries = panel.querySelector("ol");
  let source = null;
  let generation = 0;
  let previous;
  let loading = false;

  async function refresh() {
    if (!source || document.hidden || loading) return;
    const version = generation;
    loading = true;
    try {
      const response = await api(source);
      if (!response.ok) throw new Error();
      const { notifications } = await response.json();
      if (version !== generation) return;
      const signature = JSON.stringify(notifications);
      if (signature === previous) return;
      previous = signature;
      entries.replaceChildren(...notifications.map(({ created, body }) => {
        const item = document.createElement("li");
        const date = new Date(created * 1000);
        const time = document.createElement("time");
        time.dateTime = date.toISOString();
        time.textContent = date.toLocaleString();
        item.append(time, document.createTextNode(body));
        return item;
      }));
      panel.querySelector("output").textContent = notifications.length ? "" : emptyLabel();
    } catch {
      if (version === generation) {
        previous = undefined;
        panel.querySelector("output").textContent = errorLabel();
      }
    } finally {
      if (version === generation) loading = false;
    }
  }
  panel.addEventListener("toggle", () => { if (panel.open) refresh(); });
  document.addEventListener("visibilitychange", refresh);
  setInterval(() => { if (panel.open) refresh(); }, 30000);
  return function select(url) {
    if (source === url) return;
    generation++;
    source = url;
    previous = undefined;
    loading = false;
    entries.replaceChildren();
    panel.querySelector("output").textContent = "";
    panel.hidden = !url;
    if (panel.open) refresh();
  };
}
