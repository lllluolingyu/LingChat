import type { AttachmentInfo } from './protocol.ts';

export type DraftFile = AttachmentInfo & { uri: string };
export const maxFiles = 8;
const MiB = 1024 * 1024;

// Leave room for base64, the message and the envelope in a 16 MiB chat packet.
export class AttachmentError extends Error {}

export function fileLabel(size: number) {
  if (size < 1024) return size + ' B';
  if (size < MiB) return Math.ceil(size / 1024) + ' KB';
  return (size / MiB).toFixed(1) + ' MB';
}

export function validateFiles(files: AttachmentInfo[]) {
  if (files.length > maxFiles) throw new AttachmentError('Attach up to 8 items per message.');
  let total = 0;
  for (const file of files) {
    if (!Number.isSafeInteger(file.size) || file.size <= 0)
      throw new AttachmentError('Choose a nonempty file that is available on this phone.');
    const max = file.kind === 'image' ? 5 : 10;
    if (file.size > max * MiB)
      throw new AttachmentError(file.name + ' exceeds the ' + max + ' MB limit.');
    total += file.size;
  }
  if (total > 10 * MiB)
    throw new AttachmentError(
      'Attachments total more than 10 MB. Send them in separate messages.',
    );
}

export async function uploadFrame(
  text: string,
  files: DraftFile[],
  read: (file: DraftFile) => Promise<string>,
) {
  validateFiles(files);
  const attachments = [];
  for (const file of files) {
    const data = await read(file);
    const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
    if (data.length % 4 || data.length * 0.75 - padding !== file.size)
      throw new AttachmentError('An attachment changed. Remove it and select it again.');
    // Send only the basename and bytes. The host classifies and validates the content.
    attachments.push({ name: file.name, data });
  }
  return { type: 'user', text, attachments };
}
