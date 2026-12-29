import { useEffect, useRef, useState } from 'react';
import { Alert } from 'react-native';
import { Directory, File, Paths } from 'expo-file-system';
import { randomUUID } from 'expo-crypto';
import { DraftCopies, draftName, pickerCopy, staleDrafts, type PickerCache } from './draft-cache';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import * as Picker from 'expo-image-picker';
import * as Documents from 'expo-document-picker';
import { AttachmentError, maxFiles, validateFiles, type DraftFile } from './attachments';

export type Source = 'photos' | 'camera' | 'files';

const directory = new Directory(Paths.cache, 'LingChatDrafts');
let swept = false;
export function clearOldCopies() {
  if (swept) return;
  swept = true;
  try {
    if (!directory.exists) return;
    const files = directory.list().filter((item) => item instanceof File);
    for (const name of staleDrafts(files.map((file) => file.name))) {
      try {
        new File(directory, name).delete();
      } catch {}
    }
  } catch {}
}

function remove(uri: string) {
  const file = new File(uri);
  if (file.exists) file.delete();
}

function localFile(copies: DraftCopies, uri: string, name: string, source: PickerCache): DraftFile {
  const file = new File(uri);
  if (pickerCopy(Paths.cache.uri, uri, source)) {
    // Rename inside the cache. If the OS refuses a move, the original
    // picker copy still belongs to this selection and can be released.
    try {
      directory.create({ idempotent: true });
      const destination = new File(directory, draftName(randomUUID(), name));
      file.moveSync(destination, { overwrite: false });
      uri = destination.uri;
    } catch {}
    copies.own(uri);
  }
  const kind = /\.(png|jpe?g|webp|gif)$/i.test(name) ? 'image' : 'file';
  const basename = name.split(/[/\\]/).pop()?.trim() || 'attachment';
  try {
    return { uri, name: basename, size: file.size ?? 0, kind };
  } catch (error) {
    copies.release(uri);
    throw error;
  }
}

export async function readFile(item: DraftFile) {
  const file = new File(item.uri);
  if (!file.exists || file.size !== item.size)
    throw new AttachmentError('An attachment is unavailable. Remove it and select it again.');
  return file.base64();
}

// Normalize HEIC and camera photos for the image types understood by the host.
// Downsample while decoding and release each native bitmap before the next one.
async function photo(copies: DraftCopies, asset: Picker.ImagePickerAsset) {
  const context = ImageManipulator.manipulate(asset.uri, { maxWidth: 2048, maxHeight: 2048 });
  try {
    const image = await context.renderAsync();
    try {
      const result = await image.saveAsync({ format: SaveFormat.JPEG, compress: 0.88 });
      const name = asset.fileName?.replace(/\.[^.]*$/, '') || 'Photo';
      return localFile(copies, result.uri, name + '.jpg', 'ImageManipulator');
    } finally {
      image.release();
    }
  } finally {
    context.release();
  }
}

async function select(source: Source, remaining: number, copies: DraftCopies, files: DraftFile[]) {
  if (source === 'files') {
    const result = await Documents.getDocumentAsync({
      multiple: remaining > 1,
      copyToCacheDirectory: true,
    });
    if (result.canceled) return;
    for (const a of result.assets) files.push(localFile(copies, a.uri, a.name, 'DocumentPicker'));
    return;
  }
  if (source === 'camera' && !(await Picker.requestCameraPermissionsAsync()).granted)
    throw new AttachmentError('Allow camera access in Settings to take a photo.');
  const result =
    source === 'camera'
      ? await Picker.launchCameraAsync({ mediaTypes: ['images'] })
      : await Picker.launchImageLibraryAsync({
          mediaTypes: ['images'],
          allowsMultipleSelection: remaining > 1,
          selectionLimit: remaining,
          orderedSelection: true,
        });
  if (result.canceled) return;
  try {
    for (const asset of result.assets) files.push(await photo(copies, asset));
  } finally {
    for (const { uri } of result.assets) {
      if (pickerCopy(Paths.cache.uri, uri, 'ImagePicker')) {
        copies.own(uri);
        copies.release(uri);
      }
    }
  }
}

// Owned by Remote. Opening a native picker may background and unmount Chat.
export function useAttachments() {
  const [files, setFiles] = useState<DraftFile[]>([]);
  const [picking, setPicking] = useState(false);
  const generation = useRef(0);

  const [copies] = useState(() => new DraftCopies(remove));
  useEffect(
    () => () => {
      generation.current++;
      copies.close();
    },
    [copies],
  );

  function replace(next: DraftFile[], parked = false) {
    generation.current++;
    if (!parked) copies.discard(files, next);
    setFiles(next);
    setPicking(false);
  }

  async function pick(source: Source) {
    if (picking || files.length >= maxFiles) return;
    const id = ++generation.current;
    setPicking(true);
    const selected: DraftFile[] = [];
    let retained = false;
    try {
      await select(source, maxFiles - files.length, copies, selected);
      if (!selected.length || generation.current !== id) return;
      const next = files.concat(selected);
      validateFiles(next);
      setFiles(next);
      retained = true;
    } catch (err) {
      if (generation.current === id)
        Alert.alert(
          'Could not attach',
          err instanceof AttachmentError
            ? err.message
            : 'Check that the item is available on this phone and try again.',
        );
    } finally {
      if (!retained) copies.discard(selected);
      if (generation.current === id) setPicking(false);
    }
  }

  return { files, picking, pick, replace };
}

export type Attachments = ReturnType<typeof useAttachments>;
