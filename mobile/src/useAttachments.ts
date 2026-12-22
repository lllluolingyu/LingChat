import { useRef, useState } from 'react';
import { Alert } from 'react-native';
import { File } from 'expo-file-system';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import * as Picker from 'expo-image-picker';
import * as Documents from 'expo-document-picker';
import { AttachmentError, maxFiles, validateFiles, type DraftFile } from './attachments';

export type Source = 'photos' | 'camera' | 'files';

function localFile(uri: string, name: string): DraftFile {
  const file = new File(uri);
  const kind = /\.(png|jpe?g|webp|gif)$/i.test(name) ? 'image' : 'file';
  const basename = name.split(/[/\\]/).pop()?.trim() || 'attachment';
  return { uri, name: basename, size: file.size ?? 0, kind };
}

export async function readFile(item: DraftFile) {
  const file = new File(item.uri);
  if (!file.exists || file.size !== item.size)
    throw new AttachmentError('An attachment is unavailable. Remove it and select it again.');
  return file.base64();
}

// Normalize HEIC and camera photos for the image types understood by the host.
// Downsample while decoding and release each native bitmap before the next one.
async function photo(asset: Picker.ImagePickerAsset) {
  const context = ImageManipulator.manipulate(asset.uri, { maxWidth: 2048, maxHeight: 2048 });
  try {
    const image = await context.renderAsync();
    try {
      const result = await image.saveAsync({ format: SaveFormat.JPEG, compress: 0.88 });
      const name = asset.fileName?.replace(/\.[^.]*$/, '') || 'Photo';
      return localFile(result.uri, name + '.jpg');
    } finally {
      image.release();
    }
  } finally {
    context.release();
  }
}

async function select(source: Source, remaining: number): Promise<DraftFile[]> {
  if (source === 'files') {
    const result = await Documents.getDocumentAsync({
      multiple: remaining > 1,
      copyToCacheDirectory: true,
    });
    return result.canceled ? [] : result.assets.map((a) => localFile(a.uri, a.name));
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
  if (result.canceled) return [];
  const files = [];
  for (const asset of result.assets) files.push(await photo(asset));
  return files;
}

// Owned by Remote. Opening a native picker may background and unmount Chat.
export function useAttachments() {
  const [files, setFiles] = useState<DraftFile[]>([]);
  const [picking, setPicking] = useState(false);
  const generation = useRef(0);

  function replace(next: DraftFile[]) {
    generation.current++;
    setFiles(next);
    setPicking(false);
  }

  async function pick(source: Source) {
    if (picking || files.length >= maxFiles) return;
    const id = ++generation.current;
    setPicking(true);
    try {
      const selected = await select(source, maxFiles - files.length);
      if (!selected.length || generation.current !== id) return;
      const next = files.concat(selected);
      validateFiles(next);
      setFiles(next);
    } catch (err) {
      if (generation.current === id)
        Alert.alert(
          'Could not attach',
          err instanceof AttachmentError
            ? err.message
            : 'Check that the item is available on this phone and try again.',
        );
    } finally {
      if (generation.current === id) setPicking(false);
    }
  }

  return { files, picking, pick, replace };
}

export type Attachments = ReturnType<typeof useAttachments>;
