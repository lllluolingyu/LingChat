import type { SessionStatus } from './protocol';

const count = (n: number) => n.toLocaleString();
const pair = (a: number, b: number) => count(a) + ' / ' + count(b);

function elapsed(seconds: number) {
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return Math.floor(seconds / 60) + ' min ago';
  if (seconds < 86400) return Math.floor(seconds / 3600) + ' h ago';
  return Math.floor(seconds / 86400) + ' d ago';
}

export function statusDetails(s: SessionStatus) {
  const limit = Math.max(1, s.max_tokens);
  let threshold = null;
  let headroom = 'Auto-compact off';
  if (s.compact_tokens != null && s.compact_messages != null) {
    threshold = Math.min(100, Math.max(0, (100 * s.compact_tokens) / limit));
    const tokens = s.compact_tokens - s.tokens;
    const messages = s.compact_messages - s.messages;
    headroom =
      Math.min(tokens, messages) <= 0
        ? 'Auto-compact threshold reached'
        : count(tokens) + ' tokens or ' + count(messages) + ' messages until compaction';
  }
  const rates = [];
  for (const [label, cached, total] of [
    ['Last input', s.cached_tokens, s.input_tokens],
    ['Session average', s.session_cached_tokens, s.session_input_tokens],
  ] as const) {
    if (cached == null || total == null || total <= 0) continue;
    rates.push({
      label,
      value: ((cached / total) * 100).toFixed(1) + '%',
      detail: pair(cached, total),
    });
  }
  const before = s.last_compact_before_tokens;
  const after = s.last_compact_after_tokens;
  return {
    percentage: (s.tokens / limit) * 100,
    tokens: pair(s.tokens, s.max_tokens) + ' tokens',
    threshold,
    legend:
      threshold == null
        ? count(Math.max(0, limit - s.tokens)) + ' left'
        : 'Auto-compact ' + Number(threshold.toFixed(1)) + '%',
    headroom,
    meta:
      pair(s.messages, s.max_messages) + ' messages · ' + count(s.tools) + ' available tools',
    rates,
    last:
      s.last_compact_seconds_ago == null
        ? ''
        : 'Last compact ' + elapsed(s.last_compact_seconds_ago),
    reduction:
      before == null || after == null ? '' : count(before) + ' → ' + count(after) + ' tokens',
    source:
      (s.context_measured ?? !!s.input_tokens)
        ? 'Provider usage + estimated new messages'
        : 'Local estimate',
  };
}
