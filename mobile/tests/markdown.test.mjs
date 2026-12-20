import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inlineRuns, markdownBlocks, tableColumns } from '../src/markdown.ts';
import { empty, reduce } from '../src/protocol.ts';

function paragraph(source) {
  const [block] = markdownBlocks(source);
  assert.equal(block.type, 'paragraph');
  return inlineRuns(block.tokens);
}

const sources =
  '主要来源：[官方 **说明**](https://docs.example.org/a_(b)?lang=zh&amp;v=2)、[周报](https://example.org/news)。';

test('Chinese citations display labels, preserving styles, punctuation and the full target', () => {
  const runs = paragraph(sources);
  assert.equal(runs.map((r) => r.text).join(''), '主要来源：官方 说明、周报。');
  const href = 'https://docs.example.org/a_(b)?lang=zh&v=2';
  assert.deepEqual(
    runs.filter((r) => r.href),
    [
      { href, text: '官方 ' },
      { href, bold: true, text: '说明' },
      { href: 'https://example.org/news', text: '周报' },
    ],
  );
});

test('inline markup leaves escaped characters and code literal', () => {
  const runs = paragraph('这是 **加粗** 和 *强调*、~~删除~~\n下一行 `a_b **c**` &amp; \\*');
  assert.equal(runs.find((r) => r.bold).text, '加粗');
  assert.equal(runs.find((r) => r.italic).text, '强调');
  assert.equal(runs.find((r) => r.strike).text, '删除');
  assert.equal(runs.find((r) => r.code).text, 'a_b **c**');
  assert.equal(
    runs.map((r) => r.text).join(''),
    '这是 加粗 和 强调、删除\n下一行 a_b **c** & *',
  );
});

test('only web links can open, images become labels and HTML is inert', () => {
  for (const href of [
    'javascript:alert(1)',
    'file:///secret',
    'data:text/plain,foo',
    'lingchat://open',
    '//example.org',
    'https://user:pass@example.org/',
  ]) {
    assert.deepEqual(paragraph('[label](' + href + ')'), [{ text: 'label' }]);
  }
  const runs = paragraph('![diagram](https://example.org/image.png) <b>example</b>');
  assert.deepEqual(runs[0], { text: 'diagram', href: 'https://example.org/image.png' });
  assert.equal(runs.map((r) => r.text).join(''), 'diagram <b>example</b>');
  assert.deepEqual(paragraph('`[link](https://example.org)`'), [
    { code: true, text: '[link](https://example.org)' },
  ]);
});

test('headers, nested lists, quotes, rules and unclosed code survive streaming', () => {
  const blocks = markdownBlocks(
    '### 标题\n\n3. first\n   - 内层\n4. second\n\n> 说明\n\n---\n\n```ts\n**code**',
  ).filter((b) => b.type !== 'space');
  assert.deepEqual(
    blocks.map((b) => b.type),
    ['heading', 'list', 'blockquote', 'hr', 'code'],
  );
  assert.equal(blocks[1].start, 3);
  assert.equal(blocks[1].items[0].tokens.at(-1).type, 'list');
  assert.equal(blocks[4].lang, 'ts');
  assert.equal(blocks[4].text, '**code**');
});

test('table widths use visible labels and bound long prose', () => {
  const [table] = markdownBlocks(
    '| 时间 | 来源 | 备注 |\n| --- | :---: | ---: |\n| 2026-12-20 | [报告](https://example.org/a/long/path) | ' +
      '内容'.repeat(80) +
      ' |',
  );
  assert.equal(table.type, 'table');
  const [date, source, note] = tableColumns(table);
  assert.ok(source < date && date < note && note < 300);
  assert.equal(table.rows[0][1].align, 'center');
  assert.equal(inlineRuns(table.rows[0][1].tokens)[0].href, 'https://example.org/a/long/path');
});

test('streaming, final and restored messages preserve the same Markdown source', () => {
  let state = empty;
  for (const char of sources) {
    state = reduce(state, { type: 'text', text: char });
    const blocks = markdownBlocks(state.partial);
    for (const block of blocks) if (block.tokens) inlineRuns(block.tokens);
  }
  const streamed = paragraph(state.partial);
  const final = reduce(state, { type: 'final' });
  const history = reduce(empty, { type: 'hello', history: { messages: final.rows } });
  assert.equal(history.rows[0].text, sources);
  assert.deepEqual(paragraph(history.rows[0].text), streamed);
});
