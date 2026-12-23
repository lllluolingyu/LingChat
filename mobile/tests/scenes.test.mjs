import assert from 'node:assert/strict';
import test from 'node:test';
import { navigateChat, nextScene, sceneId, shouldSwitchChat } from '../src/chrome/scenes.ts';

const chat = sceneId('chat', 0, true);

test('bootstrap and same-page refresh do not animate', () => {
  const pending = sceneId('today', 0, false);
  assert.equal(nextScene(pending, chat).effect, 'none');
  assert.equal(nextScene(chat, chat).effect, 'none');
  assert.equal(nextScene('today', sceneId('today', 2, true)).effect, 'none');
  assert.equal(nextScene('inbox', pending).effect, 'none');
});

test('tab switches, including a fast reversal, stay independent of the chat visit', () => {
  let scene = nextScene('', 'today');
  for (const id of [chat, 'inbox', chat, 'today', 'inbox']) {
    scene = nextScene(scene.id, id);
    assert.deepEqual(scene, { id, effect: 'tab' });
  }
});

test('dismissing history and selecting the active chat leave the conversation alone', () => {
  assert.equal(shouldSwitchChat('current'), false);
  assert.equal(shouldSwitchChat('current', 'current'), false);
  assert.equal(shouldSwitchChat('current', 'other'), true);
  assert.equal(shouldSwitchChat('current', null), true);
  assert.equal(shouldSwitchChat(null), false);
  assert.equal(shouldSwitchChat(null, null), true);
});

test('drawer selections replace the conversation in place, even between direct pushes', () => {
  let state = { visit: 0, page: 0 };
  for (const source of ['drawer', 'drawer', 'push', 'drawer', 'push']) {
    const before = sceneId('chat', state.page, true);
    const next = navigateChat(state, source);
    assert.equal(next.visit, state.visit + 1);
    const after = sceneId('chat', next.page, true);
    assert.equal(nextScene(before, after).effect, source === 'drawer' ? 'none' : 'push');
    assert.equal(nextScene(after, 'inbox').effect, 'tab');
    state = next;
  }
});

test('device transitions have matching return directions', () => {
  for (const page of [chat, 'today', 'inbox']) {
    assert.equal(nextScene(page, 'device').effect, 'present');
    assert.equal(nextScene('device', page).effect, 'dismiss');
  }
});
