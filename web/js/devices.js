// Only the local launch-token browser can manage phone access. Never place
// invitations in a URL, browser storage, or a third-party QR renderer.
export function installDevices(api, root = document) {
  // Match the host check on the server's local device management routes.
  if (!["localhost", "127.0.0.1", "[::1]"].includes(root.location.hostname)) return () => {};
  const $ = (id) => root.getElementById(id);
  const dialog = $("devices");
  const start = $("device-start");
  const approve = $("device-approve");
  const deny = $("device-deny");
  const status = $("pair-status");
  let enabled;
  let invite = null;
  let pending = null;
  let timer;
  let generation = 0;

  async function request(path = "", method = "GET", body) {
    const r = await api("/api/devices" + path, {
      method, cache: "no-store",
      ...(body ? {headers: {"Content-Type":"application/json"}, body: JSON.stringify(body)} : {}),
    });
    // A relay can disconnect between the last poll and the click. Redraw
    // from the latest status and keep polling while the host reconnects.
    if (path === "/invite" && r.status === 503) return null;
    if (!r.ok) throw new Error(r.status === 410 ? "Invitation expired. Start again." : "Could not update devices. Reopen LingChat on this computer.");
    return r.json();
  }

  function clearQR() {
    $("device-qr").removeAttribute("src");
    $("device-payload").value = "";
    $("device-invite").hidden = true;
    $("device-manual").open = false;
  }

  function summary(count, expires) {
    const badge = $("device-summary");
    if (!Number.isSafeInteger(count) || count < 0) {
      badge.hidden = true;
      badge.textContent = "";
      return;
    }
    const next = Number.isFinite(expires) && expires ? new Date(expires * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "";
    badge.textContent = count + " active" + (count && next ? " · Next expiry " + next : "");
    badge.hidden = false;
  }

  function draw(data) {
    summary(data.devices.length, data.devices.reduce((first, d) => Math.min(first, d.expires), Infinity));
    const relay = data.relay_status;
    const unavailable = relay && relay !== "online";
    $("device-profile").textContent = data.profile + " · " + data.origin + (relay === "online" ? " · Online" : "");
    $("device-access").textContent = data.workspace + " · " + (data.tools.join(", ") || "No tools");
    const list = $("device-list");
    const previous = pending;
    pending = data.pending;
    if (invite && invite !== pending?.id) invite = null;
    const reviewing = pending?.name && !pending.approved;
    approve.hidden = !reviewing;
    $("device-match").hidden = !reviewing;
    $("device-code").textContent = reviewing ? pending.code.slice(0, 3) + " " + pending.code.slice(3) : "";
    start.hidden = Boolean(unavailable || (pending && (invite || pending.name)));
    deny.hidden = !pending;
    deny.textContent = reviewing ? "Deny" : "Cancel";
    list.hidden = Boolean(pending);
    if (!pending || pending.name || !invite) clearQR();
    if (pending) {
      const text = pending.approved ? "Approved. Waiting for the phone to connect."
        : reviewing ? "Pair this " + pending.name + "?"
        : invite ? "Scan in LingChat Mobile."
        : "An invitation is open in another tab. Pairing again replaces it.";
      status.textContent = (unavailable ? "Relay offline. Retrying…" : text) + " · " + pending.expires_in + "s left";
      return;
    }
    const paired = data.devices.some(d => d.id === previous?.id);
    status.textContent = paired ? "Phone paired." : previous ? "Invitation closed." :
      data.devices.length ? "" : "No phones connected yet.";
    if (unavailable) {
      status.textContent = ({
        connecting: "Connecting to your relay…",
        certificate: "Can’t verify the relay certificate. Check its address and certificate. Retrying…",
        rejected: "Relay registration declined. Check the key file and close duplicate servers. Retrying…",
      })[relay] || "Relay offline. Check the relay address and service. Retrying…";
    }
    list.replaceChildren();
    for (const device of data.devices) {
      const row = root.createElement("div");
      const label = root.createElement("span");
      const created = new Date(device.created * 1000).toLocaleString();
      label.textContent = device.name + " · " + device.id.slice(0, 6) + " · " + created + " · Expires " + new Date(device.expires * 1000).toLocaleString();
      const remove = root.createElement("button");
      remove.type = "button";
      remove.className = "btn";
      remove.textContent = "Revoke";
      remove.onclick = () => {
        if (confirm("Disconnect " + device.name + " and revoke its access?")) {
          refresh(() => request("/" + device.id, "DELETE"));
        }
      };
      row.append(label, remove);
      list.append(row);
    }
  }

  async function refresh(action) {
    const current = ++generation;
    clearTimeout(timer);
    if (action) start.disabled = approve.disabled = deny.disabled = true;
    try {
      if (action) await action();
      if (current !== generation) return;
      const data = await request();
      if (current !== generation) return;
      draw(data);
      if (pending || data.relay_status) timer = setTimeout(refresh, pending ? 1500 : 5000);
    } catch (error) {
      if (current !== generation) return;
      clearQR();
      status.textContent = error.message;
      approve.hidden = $("device-match").hidden = true;
      start.hidden = deny.hidden = true;
    } finally {
      if (current === generation) start.disabled = approve.disabled = deny.disabled = false;
    }
  }
  start.onclick = () => refresh(async () => {
    const current = generation;
    const data = await request("/invite","POST");
    if (!data) return;
    if (current !== generation) {
      await request("/invite/" + data.id, "DELETE");
      return;
    }
    invite = data.id;
    $("device-qr").src = data.qr;
    $("device-payload").value = data.payload;
    $("device-invite").hidden = false;
  });
  approve.onclick = () => refresh(() => request("/invite/" + pending.id + "/approve","POST",{code:pending.code}));
  deny.onclick = () => refresh(() => request("/invite/" + pending.id,"DELETE"));
  $("devices-close").onclick = () => dialog.close();
  dialog.onclose = () => {
    ++generation;
    clearTimeout(timer);
    if (invite && !pending?.approved) request("/invite/" + invite,"DELETE").catch(() => {});
    invite = pending = null;
    clearQR();
    $("device-code").textContent = "";
  };
  $("devices-open").onclick = () => {
    start.hidden = approve.hidden = deny.hidden = $("device-match").hidden = true;
    $("device-list").replaceChildren();
    $("device-setup").hidden = enabled !== false;
    $("devices-title").textContent = enabled ? "Paired devices" : "Pair a phone";
    status.textContent = enabled === undefined
      ? "Could not check mobile access. Reopen the local URL printed by LingChat on this computer."
      : enabled ? "Checking devices…" : "";
    dialog.showModal();
    if (enabled) return refresh();
  };
  return (sessions) => {
    // History can be off even when pairing is on. A missing session response
    // or an authentication error tells us nothing about the server settings.
    enabled = typeof sessions?.enabled === "boolean" ? sessions.devices_enabled === true : undefined;
    const status = enabled && sessions?.device_summary;
    summary(status?.count, status?.next_expiry);
    $("devices-open").hidden = false;
  };
}
