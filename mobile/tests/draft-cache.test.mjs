import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DraftCopies, draftName, pickerCopy, staleDrafts } from '../src/draft-cache.ts';
import { ChatCache } from '../src/chat-cache.ts';

const cache = 'file:///app/cache/';
const doc = cache + 'DocumentPicker/';
const draft = (uri) => ({ uri, name: 'report.txt', size: 12, kind: 'file' });

test('only a single native cache output from the expected picker can be moved', () => {
  for (const source of ['DocumentPicker', 'ImageManipulator', 'ImagePicker'])
    assert.ok(pickerCopy(cache, cache + source + '/name%20here.jpg', source));
  for (const uri of [
    'file:///user/photo.jpg',
    'content://provider/file',
    cache + 'ImagePicker/image.jpg',
    cache + 'DocumentPickerExtra/report.txt',
    doc,
    doc + '../report.txt',
    doc + '%2e%2e',
    doc + 'name%2fmore',
    doc + 'name%5cmore',
    doc + 'name#private',
    doc + '%',
  ])
    assert.equal(pickerCopy(cache, uri, 'DocumentPicker'), false);
});

test('only a matching receipt releases selected copies, keeping parked drafts and originals', () => {
  const removed = [];
  const copies = new DraftCopies((uri) => removed.push(uri));
  const files = [draft('A'), draft('B'), draft('original')];
  for (const uri of ['A', 'B', 'parked']) copies.own(uri);
  const state = new ChatCache();
  const row = {
    role: 'user',
    text: '',
    attachments: files,
    delivery: { id: 'sent', state: 'sending' },
  };
  state.track('one', 'sent', row, []);
  assert.equal(state.matchesSelection(files, 'other'), false);
  assert.equal(state.matchesSelection([...files], 'sent'), false);
  assert.equal(state.matchesSelection(files, 'sent'), true);
  copies.discard(files);
  copies.discard(files);
  assert.deepEqual(removed, ['A', 'B']);
  copies.close();
  assert.deepEqual(removed, ['A', 'B', 'parked']);
});

test('explicit removal preserves other selections and retries failed cleanup on exit', () => {
  const removed = [];
  const copies = new DraftCopies((uri) => {
    removed.push(uri);
    if (removed.length === 1) throw new Error('temporarily unavailable');
  });
  copies.own('first');
  copies.own('second');
  copies.discard([draft('first'), draft('second')], [draft('second')]);
  assert.deepEqual(removed, ['first']);
  copies.close();
  assert.deepEqual(removed, ['first', 'first', 'second']);
});

test('cold-start cleanup is bounded and restricted to managed filenames', () => {
  const image = draftName(randomUUID(), 'sensitive name.JPG');
  assert.ok(image.endsWith('.jpg') && !image.includes('sensitive'));
  const names = [image, draftName(randomUUID(), 'file.pdf')];
  assert.deepEqual(staleDrafts(['other.jpg', '../' + image, 'draft-user.bin', ...names]), names);
  assert.equal(
    staleDrafts(Array.from({ length: 100 }, () => draftName(randomUUID(), 'a'))).length,
    64,
  );
});
