import { decodeHTMLStrict } from 'entities';
import { Lexer, type Token, type MarkedToken, type Tokens } from 'marked';

// Keep Markdown as data. Neither the HTML renderer nor an embedded browser is
// involved, including while a reply is still arriving.
export function markdownBlocks(source: string): Token[] {
  try {
    return Lexer.lex(source, { gfm: true, breaks: true });
  } catch {
    return [{ type: 'text', text: source, raw: source }];
  }
}

type Style = {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  code?: boolean;
  href?: string;
};
export type Run = Style & { text: string };

function webLink(value: string): string | undefined {
  if (!/^https?:\/\/[^/?#]+/i.test(value) || /[\s\u0000-\u001f\u007f\\]/.test(value)) return;
  try {
    const target = new URL(value);
    if (target.hostname && !target.username && !target.password) return target.href;
  } catch {
    // Malformed or incomplete links still have a readable label.
  }
}

export function inlineRuns(tokens: Token[]): Run[] {
  const result: Run[] = [];
  function visit(parts: Token[], style: Style, depth: number) {
    for (const part of parts) {
      const t = part as MarkedToken;
      if (depth > 24) {
        result.push({ ...style, text: t.raw });
        continue;
      }
      switch (t.type) {
        case 'strong':
        case 'em':
        case 'del':
          visit(
            t.tokens,
            {
              ...style,
              [t.type === 'strong' ? 'bold' : t.type === 'em' ? 'italic' : 'strike']: true,
            },
            depth + 1,
          );
          break;
        case 'image':
        case 'link': {
          // Images are opt-in links. Rendering a reply never fetches a remote image.
          const href = webLink(
            t.type === 'link' && t.autolink ? t.href : decodeHTMLStrict(t.href),
          );
          const link = href ? { ...style, href } : style;
          if (t.tokens.length) visit(t.tokens, link, depth + 1);
          else result.push({ ...link, text: t.type === 'image' ? 'Image' : t.href });
          break;
        }
        case 'br':
          result.push({ ...style, text: '\n' });
          break;
        case 'codespan':
          result.push({ ...style, code: true, text: t.text });
          break;
        case 'text':
          if (t.tokens) visit(t.tokens, style, depth + 1);
          else result.push({ ...style, text: decodeHTMLStrict(t.text) });
          break;
        case 'escape':
          result.push({ ...style, text: t.text });
          break;
        case 'checkbox':
          break; // The parent list renders the task marker.
        default:
          result.push({ ...style, text: t.raw });
      }
    }
  }
  visit(tokens, {}, 0);
  return result;
}

// Size from visible text, then fit the actual message width (also inside
// quotes and lists). Each row must use the same column boundaries.
export function tableColumns(table: Tokens.Table, available = 0, fontScale = 1): number[] {
  const widths = table.header.map(() => 78);
  for (const row of [table.header, ...table.rows]) {
    row.forEach((cell, i) => {
      let width = 24;
      for (const run of inlineRuns(cell.tokens)) {
        for (const char of run.text) {
          // Tabular digits need a little more room than average Latin text.
          width += char.charCodeAt(0) > 255 ? 16 : char >= '0' && char <= '9' ? 9.5 : 8.5;
          if (width >= 242) break;
        }
        if (width >= 242) break;
      }
      widths[i] = Math.max(widths[i], Math.min(width, 242));
    });
  }
  const preferred = widths.map((w) => (w - 24) * fontScale + 24);
  const total = preferred.reduce((a, b) => a + b, 0);
  if (total <= available) {
    const extra = (available - total) / preferred.length;
    return preferred.map((w) => w + extra);
  }

  // Keep short labels intact. Wrap prose if it buys us a full table on
  // screen, otherwise let the reader scroll at the preferred widths.
  const floors = preferred.map((w) => Math.min(w, 24 + 96 * fontScale));
  const minimum = floors.reduce((a, b) => a + b, 0);
  if (available < minimum) return preferred;
  const share = (available - minimum) / (total - minimum);
  return preferred.map((w, i) => floors[i] + (w - floors[i]) * share);
}
