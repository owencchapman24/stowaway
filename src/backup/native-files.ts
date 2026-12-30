import { File, FileMode, Paths } from 'expo-file-system';
import { LIMITS } from '../epub-spike/limits';
import type { Seekable } from '../epub-spike/zip';
import { sourceAssetPath } from '../images/files';
import { isAttemptId } from '../storage/epub-validation';
import { assetPath } from '../storage/local-files';
import { bounds, ensure } from './stream';

export function read(file: File, max = bounds.bytes): Seekable {
  const size = file.size;
  ensure(Number.isSafeInteger(size) && size > 0 && size <= max, 'file size');
  const handle = file.open(FileMode.ReadOnly);
  try {
    ensure(handle.size === size, 'opened size');
    return {
      get size() { return handle.size ?? -1; },
      async read(at, n) {
        ensure(Number.isSafeInteger(at) && at >= 0 && Number.isSafeInteger(n) &&
          n >= 0 && n <= bounds.chunk && at + n <= size, 'read range');
        // A ZIP member can have an empty local or central extra field.
        if (n === 0) return new Uint8Array(0);
        handle.offset = at;
        const data = handle.readBytes(n);
        ensure(data.length === n, 'short read');
        return data;
      },
      close() { handle.close(); },
    };
  } catch (error) { handle.close(); throw error; }
}

export function checkPayloadPath(path: string) {
  const [root, id, name, ...rest] = path.split('/');
  if (root === 'assets') assetPath(path);
  else if (root === 'source-assets') sourceAssetPath(path);
  else ensure(root === 'epub' && id && isAttemptId(id) && name && !rest.length &&
    (name === 'original.epub' || /^[a-f0-9]{64}\.(png|jpeg|webp)$/.test(name)), 'library path');
}

export async function libraryFile(path: string, directory?: string) {
  checkPayloadPath(path);
  return read(new File(directory ?? Paths.document, path), LIMITS.archive);
}
