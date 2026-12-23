export type Destination = 'today' | 'inbox' | 'chat' | 'device';
export type Scene = {
  id: string;
  effect: 'none' | 'tab' | 'push' | 'present' | 'dismiss';
};

// Only direct navigation (toolbar New chat or Fork) pushes a page. The
// drawer replaces the conversation under the existing page as it closes.
export type ChatNavigation = { visit: number; page: number };
export function navigateChat(state: ChatNavigation, source: 'drawer' | 'push'): ChatNavigation {
  return { visit: state.visit + 1, page: source === 'push' ? state.page + 1 : state.page };
}

export function sceneId(page: Destination, chatPage: number, ready: boolean) {
  return !ready ? '' : page === 'chat' ? 'chat:' + chatPage : page;
}

export function nextScene(from: string, id: string): Scene {
  if (!from || !id || from === id) return { id, effect: 'none' };
  if (id === 'device') return { id, effect: 'present' };
  if (from === 'device') return { id, effect: 'dismiss' };
  if (from.startsWith('chat:') && id.startsWith('chat:')) return { id, effect: 'push' };
  return { id, effect: 'tab' };
}

// Dismissals carry no selection. A null selection explicitly starts a new
// chat, even if Home has not assigned the current conversation an id yet.
export function shouldSwitchChat(
  current: string | null,
  selection?: string | null,
): selection is string | null {
  return selection !== undefined && (selection === null || selection !== current);
}

// Fractional tab positions let the highlight follow the finger while the
// actual screen, keyboard and chat socket stay in place until release.
export function tabPosition(x: number, width: number, count: number, rtl: boolean) {
  const raw = (x / width) * count - 0.5;
  return Math.max(0, Math.min(count - 1, rtl ? count - 1 - raw : raw));
}
