import { randomUUID } from 'expo-crypto';
import { Directory, File, FileMode, Paths } from 'expo-file-system';
import { BUILD_AUDIENCE } from '../config/build-audience';
import { LIMITS } from '../epub-spike/limits';
import type { Seekable } from '../epub-spike/zip';
import { requireCurrentWriter, type SqlDatabase } from '../storage/database';
import { openNativeLibrary } from '../storage/native-library';
import { nativeFiles } from '../storage/files';
import { cleanupStoryRenders } from '../storage/render-cleanup';
import type { EpubAction, SavedEdition } from '../storage/epub-maintenance';
import { relativeFile } from '../storage/file-primitives';
import { createEpubImporter } from './epub-import';
import { ImportFileError, type EpubFiles } from './epub-files';

function reader(file: File): Seekable {
  const size = file.size;
  if (!Number.isSafeInteger(size) || size <= 0 || size > LIMITS.archive) throw new ImportFileError('size');
  const handle = file.open(FileMode.ReadOnly);
  try {
    if (handle.size !== size) throw new ImportFileError('io');
    return {
      get size() { return handle.size ?? -1; },
      async read(at, n) {
        if (!Number.isSafeInteger(at) || at < 0 || !Number.isSafeInteger(n) || n < 0 ||
            n > LIMITS.buffer || at + n > size) throw new ImportFileError('io');
        if (!n) return new Uint8Array(0);
        handle.offset = at;
        const bytes = handle.readBytes(n);
        if (bytes.length !== n) throw new ImportFileError('io');
        return bytes;
      },
      close() { handle.close(); },
    };
  } catch (error) { handle.close(); throw error; }
}

async function pick(): Promise<Seekable | null> {
  if (BUILD_AUDIENCE !== 'internal-personal') throw new ImportFileError('io');
  let selected: File | File[];
  try {
    // SDK 57's object overload reports provider errors as cancellation.
    selected = await File.pickFileAsync(undefined, 'application/epub+zip');
  } catch (error) {
    if ((error as { code?: string } | null)?.code === 'ERR_FILE_PICKING_CANCELLED') return null;
    throw new ImportFileError('io');
  }
  if (BUILD_AUDIENCE !== 'internal-personal' || Array.isArray(selected)) throw new ImportFileError('io');
  return reader(selected);
}

function editionFiles(db: SqlDatabase, root?: string): EpubFiles {
  function uri(path: string) {
    requireCurrentWriter(db);
    if (path !== 'epub' && !path.startsWith('epub/')) throw new ImportFileError('io');
    return Paths.join(root ?? Paths.document, relativeFile(path));
  }

  function kind(path: string) {
    const info = Paths.info(uri(path));
    if (!info.exists) return 'missing';
    if (typeof info.isDirectory !== 'boolean') throw new ImportFileError('io');
    return info.isDirectory ? 'directory' : 'file';
  }

  return {
    uuid: randomUUID,
    available: () => Paths.availableDiskSpace,
    pick() { requireCurrentWriter(db); return pick(); },
    kind,
    open: async (path) => reader(new File(uri(path))),
    createDirectory(path) {
      new Directory(uri('epub')).create({ intermediates: true, idempotent: true });
      new Directory(uri(path)).create({ idempotent: false, overwrite: false });
    },
    create(path) {
      if (kind(path) !== 'missing') throw new ImportFileError('io');
      const file = new File(uri(path));
      file.create({ overwrite: false });
      const handle = file.open(FileMode.WriteOnly);
      let length = 0;
      return {
        write(bytes) {
          if (bytes.length > LIMITS.buffer) throw new ImportFileError('io');
          handle.writeBytes(bytes);
          length += bytes.length;
        },
        close() {
          handle.close();
          if (file.size !== length) throw new ImportFileError('io');
        },
      };
    },
    list: (path) => new Directory(uri(path)).list().map((entry) => entry.name),
    removeFile(path) {
      if (kind(path) !== 'file') throw new ImportFileError('io');
      new File(uri(path)).delete();
    },
    removeEmptyDirectory(path) {
      const dir = new Directory(uri(path));
      if (dir.list().length !== 0) throw new ImportFileError('io');
      dir.delete();
    },
  };
}

const services = new WeakMap<SqlDatabase, { service: Service; root?: string }>();
export async function nativeEpubImporter() {
  if (BUILD_AUDIENCE !== 'internal-personal') throw new Error('EPUB import is unavailable in this build.');
  return (await localService()).service;
}
async function localService() {
  // Never allow a different database to classify the normal library's files as orphans.
  const { db, root } = await openNativeLibrary();
  let service = services.get(db);
  if (!service) {
    service = { service: createEpubImporter(db, editionFiles(db, root)), root };
    services.set(db, service);
  }
  return service;
}

type Service = ReturnType<typeof createEpubImporter>;
export async function importFile(...args: Parameters<Service['selectAndImport']>) {
  return (await nativeEpubImporter()).selectAndImport(...args);
}
export async function manageFile(target: SavedEdition, action: EpubAction,
  options: Omit<NonNullable<Parameters<Service['manage']>[2]>, 'cleanupRenders'>) {
  if (action === 'select-original' && BUILD_AUDIENCE !== 'internal-personal') throw new ImportFileError('io');
  const { service, root } = await localService();
  return service.manage(target, action, { ...options, cleanupRenders: () => cleanupStoryRenders(nativeFiles(root), target.bookId) });
}
export async function recoverFiles(target?: SavedEdition) {
  const { service, root } = await localService();
  const result = await service.recover(target?.packageId);
  if (target) {
    try { await cleanupStoryRenders(nativeFiles(root), target.bookId); } catch { result.pending = true; }
  }
  return result;
}
