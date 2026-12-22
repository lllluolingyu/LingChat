import assert from "node:assert/strict";
import { test } from "node:test";
import { createStatusCard } from "../../lingchat/shared/status-card.js";

// Model only the dialog lifecycle. The browser owns focus trapping and Esc.
class Element {
  children = [];
  listeners = {};
  attributes = {};
  style = {};
  find(cls) {
    if (this.className === cls) return this;
    return this.children.map(el => el.find(cls)).find(Boolean);
  }
  get firstChild() { return this.children[0]; }
  append(...children) { this.children.push(...children); }
  appendChild(child) { this.append(child); }
  setAttribute(key, value) { this.attributes[key] = value; }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  showModal() { this.visible = true; }
  close() { this.visible = false; this.listeners.close(); }
  remove() { this.removed = true; }
  text() { return [this.textContent, ...this.children.map(el => el.text())].join(" "); }
}

const commands = [{ name: "/status", kind: "session" }];

test("only advertised session commands can suppress an optimistic message", () => {
  const card = createStatusCard();
  card.reset([{ name: "/status" }]);
  assert.equal(card.begin("/status"), false);
  card.reset(commands);
  for (const text of [" /status", "/status-page", "/compact", "hello"]) {
    assert.equal(card.begin(text), false);
  }
  assert.equal(card.begin("/STATUS"), true);
  assert.equal(card.accept({ command: "/compact" }), false);
  assert.equal(card.finish(), false);
});

test("close and backdrop restore focus, while session switches discard the old card", () => {
  const body = new Element();
  globalThis.document = { body, documentElement: { lang: "zh-CN" }, createElement: () => new Element() };
  let focused = 0;
  const card = createStatusCard(() => focused++);
  card.reset(commands);
  function show(frame) {
    assert.equal(card.begin("/status"), true);
    assert.equal(card.accept({ command: "/status", ...frame }), true);
    assert.equal(card.finish(), true);
    const dialog = body.children.at(-1);
    assert.equal(dialog.visible, true);
    return dialog;
  }
  const dialog = show({ status: {
    model: "<model>", tokens: 32000, max_tokens: 128000, tools: 3,
    messages: 12, max_messages: 40, cached_tokens: 900, input_tokens: 1000,
  } });
  assert.match(dialog.text(), /会话状态.*<model>.*25.0%.*96,000.*90.0%/);
  const closeButton = dialog.firstChild.firstChild.children[1];
  closeButton.listeners.click();
  assert.equal(dialog.removed, true);
  assert.equal(focused, 1);
  const fallback = show({ text: "Local estimate" });
  assert.match(fallback.text(), /Local estimate/);
  fallback.listeners.click({ target: fallback });
  assert.equal(focused, 2);
  const stale = show({ content: "Old session" });
  card.reset([]);
  assert.equal(stale.removed, true);
  assert.equal(focused, 2);
});

test("status marks the configured threshold and separates last and weighted cache hits", () => {
  const body = new Element();
  globalThis.document = { body, documentElement: { lang: "en" }, createElement: () => new Element() };
  const card = createStatusCard();
  const show = changes => {
    card.accept({ command: "/status", status: {
      model: "model", tokens: 12416, max_tokens: 128000, tools: 3, messages: 10, max_messages: 200,
      compact_tokens: 96000, compact_messages: 150,
      cached_tokens: 0, input_tokens: 11000, session_cached_tokens: 86000, session_input_tokens: 100000,
      context_measured: false, compaction_count: 2, last_compact_seconds_ago: 1080,
      last_compact_before_tokens: 109000, last_compact_after_tokens: 14000,
      ...changes,
    } });
    return body.children.at(-1);
  };
  const dialog = show({});
  assert.equal(dialog.find("sc-tick").style.left, "75%");
  assert.match(dialog.text(), /9.7%.*Auto-compact 75%.*83,584 tokens or 140 messages/);
  assert.match(dialog.text(), /Last input.*0\.0%.*Session average.*86\.0%/);
  assert.match(dialog.text(), /Compactions.*2.*18 min ago.*109,000 → 14,000 tokens.*Local estimate/);
  for (const values of [{ messages: 151 }, { tokens: 96000 }]) {
    assert.match(show(values).text(), /Auto-compact threshold reached/);
  }
  const fresh = show({ compact_tokens: null, compact_messages: null, input_tokens: null,
    session_input_tokens: 0, compaction_count: 0 });
  assert.equal(fresh.find("sc-tick"), undefined);
  assert.match(fresh.text(), /Auto-compact off.*Awaiting provider usage/);
  assert.doesNotMatch(fresh.text(), /Last compact|Last input|Session average|NaN/);
});
