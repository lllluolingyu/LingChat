import test from 'node:test';
import assert from 'node:assert/strict';
import { uploadFrame, validateFiles } from '../src/attachments.ts';
import { ChatCache } from '../src/chat-cache.ts';
import { empty, reduce } from '../src/protocol.ts';

const file = { name: 'notes.txt', size: 2, kind: 'file', uri: 'file:///private/test' };
const photo = { name: '照片.jpg', size: 3, kind: 'image', uri: 'file:///private/picture' };

test('attachment-only uploads send names and bytes, never phone paths', async () => {
  const message = await uploadFrame('', [photo, file], async (f) =>
    f === file ? 'SGk=' : '/9j/',
  );
  assert.deepEqual(message, {
    type: 'user',
    text: '',
    attachments: [
      { name: photo.name, data: '/9j/' },
      { name: file.name, data: 'SGk=' },
    ],
  });
  const live = reduce(empty, { type: 'sent', text: '', attachments: [photo, file] });
  assert.equal(live.rows[0].text, '');
  assert.equal(live.rows[0].attachments[0].name, photo.name);
  assert.doesNotMatch(JSON.stringify(live), /private|uri/);
});

test('attachment and encoded packet limits are checked before transmission', async () => {
  const MiB = 1024 * 1024;
  const big = { ...file, size: 10 * MiB };
  validateFiles([big]);
  validateFiles(Array(8).fill(file));
  assert.throws(() => validateFiles(Array(9).fill(file)), /up to 8/);
  assert.throws(() => validateFiles([{ ...file, size: 0 }]), /nonempty/);
  assert.throws(() => validateFiles([{ ...photo, size: 5 * MiB + 1 }]), /5 MB/);
  assert.throws(() => validateFiles([{ ...file, size: 10 * MiB + 1 }]), /10 MB/);
  let read = false;
  await assert.rejects(
    uploadFrame('text', [big, file], async () => {
      read = true;
    }),
    /total/,
  );
  assert.equal(read, false);
  await assert.rejects(
    uploadFrame('text', [file], async () => 'WA=='),
    /changed/,
  );
});

test('saved, live and incremental replies keep the server fork boundary across hidden tools', () => {
  const cache = new ChatCache();
  const session = 'chat';
  const user = { role: 'user', text: '', attachments: [{ ...photo, data: 'omitted' }] };
  const reply = { role: 'assistant', text: '**Answer**', seq: 7 };
  const first = cache.merge({
    type: 'hello',
    session,
    history: { messages: [user], cursor: 'one' },
  });
  const live = reduce(reduce(empty, first), { type: 'final', text: reply.text, seq: 7 });
  const merged = cache.merge({
    type: 'hello',
    session,
    history: { messages: [reply], offset: 1, cursor: 'two' },
  });
  assert.deepEqual(live.rows[1], reply);
  assert.deepEqual(reduce(empty, merged).rows, live.rows);
  assert.doesNotMatch(JSON.stringify(cache.get(session)), /private|omitted/);
  assert.equal(reduce(empty, { type: 'final', text: 'zero', seq: 0 }).rows[0].seq, 0);
  assert.equal(reduce(empty, { type: 'final', text: 'no', seq: -1 }).rows[0].seq, undefined);
});
