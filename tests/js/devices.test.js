import assert from "node:assert/strict";
import { test } from "node:test";
import { installDevices } from "../../web/js/devices.js";

function setup(hostname, sessions, response = {}) {
  const elements = {};
  const root = {
    location: { hostname },
    getElementById(id) {
      return elements[id] ??= {
        hidden: id === "devices-open",
        showModal() { this.open = true; },
        replaceChildren() {},
        removeAttribute() {},
      };
    },
  };
  const calls = [];
  const configure = installDevices(async (url, { method }) => {
    calls.push([method, url]);
    return typeof response === "function" ? response(method) : response;
  }, root);
  configure(sessions);
  return { calls, button: root.getElementById("devices-open"), elements };
}

test("local sidebar explains setup without querying disabled management routes", () => {
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    const { calls, button, elements } = setup(host, { enabled: true, sessions: [] });
    assert.equal(button.hidden, false);
    button.onclick();
    assert.equal(elements.devices.open, true);
    assert.equal(elements["device-setup"].hidden, false);
    assert.equal(elements["device-start"].hidden, true);
    assert.deepEqual(calls, []);
  }
});

test("mobile access can be enabled even with history disabled", async () => {
  const { calls, button, elements } = setup("localhost", { enabled: false, devices_enabled: true }, {
    ok: true,
    json: () => ({ profile: "test", origin: "https://chat.example.net", tools: [], devices: [] }),
  });
  assert.equal(button.hidden, false);
  await button.onclick();
  assert.deepEqual(calls, [["GET", "/api/devices"]]);
  assert.equal(elements["device-setup"].hidden, true);
  assert.equal(elements["device-start"].hidden, false);
});

test("missing session information never looks like mobile access is off", () => {
  for (const sessions of [null, { detail: "Unauthorized" }]) {
    const { calls, button, elements } = setup("localhost", sessions);
    button.onclick();
    assert.equal(elements["device-setup"].hidden, true);
    assert.match(elements["pair-status"].textContent, /local URL/);
    assert.deepEqual(calls, []);
  }
});

test("local device management reports relay availability before offering a QR", async () => {
  for (const relay_status of ["connecting", "certificate", "rejected", "offline", "online"]) {
    const { button, elements } = setup("localhost", { enabled:true, devices_enabled:true }, {
      ok:true,
      json: () => ({profile:"test", origin:"Relay · example.org", tools:[], devices:[], relay_status}),
    });
    await button.onclick();
    elements.devices.onclose();
    assert.equal(elements["device-start"].hidden,relay_status!=="online");
    if (relay_status === "online") assert.match(elements["device-profile"].textContent, /Online/);
    else assert.match(elements["pair-status"].textContent,/relay/i);
  }
});

test("losing the relay during pairing returns to the live status", async () => {
  let relay_status = "online";
  const { button, elements, calls } = setup("localhost", { enabled: true, devices_enabled: true }, method => {
    if (method === "POST") {
      relay_status = "offline";
      return { ok: false, status: 503 };
    }
    return {
      ok: true,
      json: () => ({ profile: "test", origin: "Relay · example.org", tools: [], devices: [], relay_status }),
    };
  });
  await button.onclick();
  await elements["device-start"].onclick();
  elements.devices.onclose();
  assert.deepEqual(calls.map(([method]) => method), ["GET", "POST", "GET"]);
  assert.equal(elements["device-start"].hidden, true);
  assert.match(elements["pair-status"].textContent, /Relay offline/);
});

test("remote pages and rejected management requests cannot offer pairing", async () => {
  const sessions = { enabled: true, devices_enabled: true };
  assert.equal(setup("chat.example.net", sessions).button.hidden, true);
  const { button, elements } = setup("localhost", sessions, { ok: false, status: 403 });
  await button.onclick();
  assert.equal(elements["device-start"].hidden, true);
  assert.match(elements["pair-status"].textContent, /Reopen LingChat/);
});
test("the sidebar displays counts and next expiry without polling or identifying phones", () => {
  const { calls, elements } = setup("localhost", {
    enabled: true, devices_enabled: true, device_summary: { count: 2, next_expiry: 1900000000 },
  });
  assert.equal(elements["device-summary"].hidden, false);
  assert.match(elements["device-summary"].textContent, /^2 active · Next expiry .+/);
  assert.deepEqual(calls, []);
  const external = setup("external.invalid", {enabled:true, devices_enabled:true,
    device_summary: {count: 3, next_expiry: 1900000000}});
  assert.equal(external.elements["device-summary"], undefined);
});
