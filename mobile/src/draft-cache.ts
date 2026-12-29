import type { DraftFile } from './attachments.ts';

// Only the native picker's temporary output may be moved. Never operate on
// content://, a library asset, a user-selected directory or a sibling cache.
export type PickerCache = 'DocumentPicker' | 'ImageManipulator' | 'ImagePicker';
export function pickerCopy(root: string, uri: string, source: PickerCache) {
  const prefix = root.replace(/\/+$/, '') + '/' + source + '/';
  if (!root.startsWith('file:///') || !uri.startsWith(prefix)) return false;
  const name = uri.slice(prefix.length);
  try {
    return (
      !!name &&
      !/[/\\?#\0]/.test(decodeURIComponent(name)) &&
      !['.', '..'].includes(decodeURIComponent(name))
    );
  } catch {
    return false;
  }
}

export function draftName(id: string, name: string) {
  const ext = /\.(png|jpe?g|webp|gif)$/i.exec(name)?.[1].toLowerCase() || 'bin';
  return 'draft-' + id + '.' + ext;
}

// List only our dedicated directory. Selection is memory-only, so on a cold
// start none of the previous process's temporary copies belong to live drafts.
export function staleDrafts(names: Iterable<string>) {
  const stale = [];
  for (const name of names) {
    if (/^draft-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.(png|jpe?g|webp|gif|bin)$/.test(name))
      stale.push(name);
    if (stale.length === 64) break;
  }
  return stale;
}

export class DraftCopies {
  private owned = new Set<string>();
  private unlink: (uri: string) => void;

  constructor(unlink: (uri: string) => void) {
    this.unlink = unlink;
  }
  own(uri: string) {
    this.owned.add(uri);
  }
  discard(files: DraftFile[], keep: DraftFile[] = []) {
    const retained = new Set(keep.map((item) => item.uri));
    for (const { uri } of files) if (!retained.has(uri)) this.release(uri);
  }
  release(uri: string) {
    if (!this.owned.has(uri)) return;
    try {
      this.unlink(uri);
      this.owned.delete(uri);
    } catch {
      // Retry when the owner exits or at the next app launch.
    }
  }
  close() {
    for (const uri of this.owned) this.release(uri);
  }
}
