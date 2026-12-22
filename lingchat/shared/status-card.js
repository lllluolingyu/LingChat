// A session snapshot lives outside the thread. It never gets a message
// sequence, and closing it must not require fetching the transcript again.
function node(tag, cls, text) {
  const element = document.createElement(tag);
  if (cls) element.className = cls;
  if (text != null) element.textContent = text;
  return element;
}

function elapsed(seconds, zh) {
  if (seconds < 60) return zh ? "刚刚" : "just now";
  const [scale, unit] = seconds < 3600 ? [60, zh ? "分钟" : "min"]
    : seconds < 86400 ? [3600, zh ? "小时" : "h"] : [86400, zh ? "天" : "d"];
  return Math.floor(seconds / scale) + " " + unit + (zh ? "前" : " ago");
}

function details(data, zh) {
  const number = new Intl.NumberFormat(zh ? "zh-CN" : "en-US").format;
  const percent = (a, b) => (a / Math.max(1, b) * 100).toFixed(1) + "%";
  const pair = (a, b) => number(a) + " / " + number(b);
  const context = node("section", "sc-context");
  const heading = node("div", "sc-line");
  heading.append(
    node("strong", "", zh ? "上下文用量" : "Context usage"),
    node("strong", "sc-percent", percent(data.tokens, data.max_tokens)),
  );
  const track = node("div", "sc-track");
  const bar = node("progress");
  bar.max = Math.max(1, data.max_tokens);
  bar.value = data.tokens;
  bar.setAttribute("aria-label", heading.firstChild.textContent);
  track.appendChild(bar);
  const counts = node("div", "sc-line sc-counts");
  counts.appendChild(node("span", "", pair(data.tokens, data.max_tokens) + " tokens"));
  context.append(heading, track, counts);
  if (data.compact_tokens != null && data.compact_messages != null) {
    const threshold = 100 * data.compact_tokens / bar.max;
    const tick = node("span", "sc-tick");
    tick.style.left = Math.min(100, Math.max(0, threshold)) + "%";
    tick.setAttribute("aria-hidden", "true");
    track.appendChild(tick);
    const label = node("span", "sc-key",
      (zh ? "自动压缩 " : "Auto-compact ") + Number(threshold.toFixed(1)) + "%");
    label.title = number(data.compact_tokens) + " tokens" + (zh ? " 或 " : " or ")
      + number(data.compact_messages) + (zh ? " 条消息" : " messages");
    counts.appendChild(label);
    const tokens = data.compact_tokens - data.tokens;
    const messages = data.compact_messages - data.messages;
    const reached = Math.min(tokens, messages) <= 0;
    const gap = zh ? "距自动压缩还剩 " + number(tokens) + " tokens 或 " + number(messages) + " 条消息"
      : number(tokens) + " tokens or " + number(messages) + " messages until compaction";
    context.appendChild(node("p", reached ? "sc-gap sc-percent" : "sc-gap",
      reached ? (zh ? "已达到自动压缩阈值" : "Auto-compact threshold reached") : gap));
  } else {
    const remaining = number(Math.max(0, data.max_tokens - data.tokens));
    counts.appendChild(node("span", "", zh ? "剩余 " + remaining : remaining + " left"));
    context.appendChild(node("p", "sc-gap", zh ? "自动压缩已关闭" : "Auto-compact off"));
  }
  const meta = pair(data.messages, data.max_messages) + (zh ? " 条消息" : " messages")
    + "  ·  " + number(data.tools) + (zh ? " 个可用工具" : " available tools");
  context.appendChild(node("p", "sc-muted", meta));

  const cache = node("section", "sc-section");
  cache.appendChild(node("strong", "", zh ? "缓存命中率" : "Cache hit rate"));
  const rates = node("dl", "sc-rates");
  for (const [title, cached, total] of [
    [zh ? "最近一次输入" : "Last input", data.cached_tokens, data.input_tokens],
    [zh ? "会话平均" : "Session average", data.session_cached_tokens, data.session_input_tokens],
  ]) {
    if (cached == null || !(total > 0)) continue;
    const column = node("div");
    const value = node("dd", "", percent(cached, total));
    value.appendChild(node("small", "", pair(cached, total)));
    column.append(node("dt", "", title), value);
    rates.appendChild(column);
  }
  cache.appendChild(rates.firstChild ? rates
    : node("p", "sc-muted", zh ? "等待服务端报告用量" : "Awaiting provider usage"));
  const parts = [
    node("h3", "", data.model), node("p", "sc-runtime", data.runtime),
    context, cache,
  ];
  if (data.compaction_count != null) {
    const history = node("section", "sc-section");
    const line = node("div", "sc-line");
    line.append(
      node("strong", "", zh ? "压缩次数" : "Compactions"),
      node("strong", "", number(data.compaction_count)),
    );
    history.appendChild(line);
    if (data.compaction_count > 0) {
      const last = node("div", "sc-line sc-counts");
      if (data.last_compact_seconds_ago != null) {
        last.appendChild(node("span", "", (zh ? "上次压缩 " : "Last compact ")
          + elapsed(data.last_compact_seconds_ago, zh)));
      }
      if (data.last_compact_before_tokens != null && data.last_compact_after_tokens != null) {
        last.appendChild(node("span", "sc-reduction", number(data.last_compact_before_tokens)
          + " → " + number(data.last_compact_after_tokens) + " tokens"));
      }
      if (last.firstChild) history.appendChild(last);
    }
    parts.push(history);
  }
  const measured = data.context_measured ?? (data.input_tokens > 0);
  const source = measured
    ? (zh ? "服务端用量 + 新增消息估算" : "Provider usage + estimated new messages")
    : (zh ? "本地估算" : "Local estimate");
  parts.push(node("footer", "", source));
  return parts;
}

export function createStatusCard(restoreFocus) {
  let dialog;
  let available = false;
  let pending = false;
  let received = false;

  function close() {
    if (!dialog) return;
    const current = dialog;
    dialog = null;
    current.close();
    current.remove();
  }

  function open(frame) {
    close();
    const zh = document.documentElement.lang.startsWith("zh");
    dialog = node("dialog", "session-status");
    dialog.setAttribute("aria-labelledby", "session-status-title");
    const card = node("article");
    const header = node("header");
    const title = node("h2", "", zh ? "会话状态" : "Session status");
    title.id = "session-status-title";
    const dismiss = node("button", "", "×");
    dismiss.type = "button";
    dismiss.setAttribute("aria-label", zh ? "关闭会话状态" : "Close session status");
    dismiss.autofocus = true;
    header.append(title, dismiss);
    card.appendChild(header);
    const data = frame.status;
    if (data) {
      const meta = [data.profile, data.session].filter(Boolean).join("  ·  ");
      if (meta) title.appendChild(node("small", "", meta));
      card.append(...details(data, zh));
    } else {
      card.appendChild(node("p", "sc-text", frame.content ?? frame.text));
    }
    dialog.appendChild(card);
    const current = dialog;
    dismiss.addEventListener("click", () => current.close());
    current.addEventListener("click", e => {
      if (e.target === current) current.close();
    });
    current.addEventListener("close", () => {
      current.remove();
      if (current === dialog) {
        dialog = null;
        restoreFocus();
      }
    });
    document.body.appendChild(current);
    current.showModal();
  }

  return {
    reset(commands) {
      close();
      available = Array.isArray(commands) && commands.some(c => c.name === "/status" && c.kind === "session");
      pending = received = false;
    },
    // Only skip optimistic rendering for a server-advertised session control.
    begin(text) {
      received = false;
      pending = available && /^\/status(?:@[^\s]+)?(?:\s|$)/i.test(text);
      return pending;
    },
    accept(frame) {
      if (frame.command !== "/status") return false;
      open(frame);
      received = true;
      return true;
    },
    finish() {
      const unchanged = pending && received;
      pending = received = false;
      return unchanged;
    },
  };
}
