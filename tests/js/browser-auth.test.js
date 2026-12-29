import test from "node:test";
import assert from "node:assert/strict";
import { browserAccess } from "../../lingchat/shared/browser-auth.js";

for (const header of ["X-AgentGUI-Token", "X-LingChat-Token"]) {
  test(header + " scrubs even with blocked storage and uses fresh upgrade tickets", async () => {
    const history = [], calls = [], sockets = [];
    const win = {
      location: new URL("https://localhost:8000/?token=private#session-a"),
      history: { replaceState(_state, _title, path) { history.push(path); } },
      get sessionStorage() { throw Error("blocked"); },
      async fetch(url, opts) {
        calls.push({url, token: opts.headers.get(header)});
        return Response.json({ticket: "once-" + calls.length});
      },
      WebSocket: class { constructor(url, protocols) { sockets.push({url, protocols}); } },
    };
    const access = browserAccess("example", header, win);
    assert.deepEqual(history, ["/#session-a"]);
    await access.socket("session-a", () => true);
    await access.socket("session-b", () => false);
    await access.socket("session-a", () => true);
    assert.deepEqual(calls.map(c => c.token), ["private", "private", "private"]);
    assert.ok(calls.every(c => !c.url.includes("private")));
    assert.deepEqual(sockets.map(s => s.url), Array(2).fill("wss://localhost:8000/ws?session=session-a"));
    assert.deepEqual(sockets.map(s => s.protocols), [
      ["lingchat.v2","ticket.once-1"], ["lingchat.v2","ticket.once-3"],
    ]);
    await assert.rejects(access.api("https://other.example/"));
  });
}
test("one-time entry is exchanged once across API and socket startup", async () => {
  const stored = new Map();
  const calls = [];
  const win = {
    location: new URL("http://localhost:8000/#entry=short"),
    history:{replaceState(_state, _title, path){assert.equal(path, "/");}},
    sessionStorage: { setItem(key, value) {stored.set(key, value);} },
    async fetch(url, opts) {
      calls.push(url);
      if (url === "/api/browser-login") {
        assert.equal(opts.headers["X-Browser-Entry"], "short");
        return Response.json({token:"kept-in-tab"});
      }
      assert.equal(opts.headers.get("X-Auth"), "kept-in-tab");
      return Response.json({ticket:"only-use"});
    },
    WebSocket: class {},
  };
  const auth = browserAccess("token", "X-Auth", win);
  await Promise.all([auth.api("/api/sessions"), auth.socket(null, () => true)]);
  assert.equal(calls.filter(c => c === "/api/browser-login").length, 1);
  assert.equal(stored.get("token"), "kept-in-tab");
});
