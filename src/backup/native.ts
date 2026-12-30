import { AppState, Platform } from 'react-native';
import { randomUUID } from 'expo-crypto';
import { Directory, File, FileMode, Paths } from 'expo-file-system';
import { BUILD_AUDIENCE } from '../config/build-audience';
import { LIMITS } from '../epub-spike/limits';
import type { Seekable } from '../epub-spike/zip';
import { sourceAssetPath } from '../images/files';
import { isAttemptId } from '../storage/epub-validation';
import { assetPath } from '../storage/local-files';
import { openNativeLibrary } from '../storage/native-library';
import { createBackupExport, type TemporaryBackup } from './export';
import { previewBackup, type PreviewPhase, type PreviewResult } from './preview';
import { allocatePreview, clearPreviews } from './preview-storage';
import { bounds, ensure } from './stream';

const allowed = () => Platform.OS === 'ios' && BUILD_AUDIENCE === 'internal-personal';
const foreground = () => AppState.currentState === 'active';

function read(file: File, max = bounds.bytes): Seekable {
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

async function open(path: string) {
  const [root, id, name, ...rest] = path.split('/');
  if (root === 'assets') assetPath(path);
  else if (root === 'source-assets') sourceAssetPath(path);
  else ensure(root === 'epub' && id && isAttemptId(id) && name && !rest.length &&
    (name === 'original.epub' || /^[a-f0-9]{64}\.(png|jpeg|webp)$/.test(name)), 'library path');
  return read(new File(Paths.document, path), LIMITS.archive);
}

// A dedicated cache root never contains Library files or the user's chosen destination.
const rootDirectory = () => new Directory(Paths.cache, 'stowaway-exports-v1');
function workspace(root: Directory, key: string) {
  const date = key.slice(0, 10), id = key.slice(11);
  ensure(/^\d{4}-\d{2}-\d{2}-/.test(key) && isAttemptId(id), 'temporary ID');
  const name = 'Stowaway-' + date + '-' + id.slice(0, 8) + '.stowaway';
  const folder = new Directory(root, key);
  const marker = new File(folder, 'export.owner'), archive = new File(folder, name);
  const signature = 'Stowaway Library export v1\n' + key;
  function owned() {
    return marker.exists && marker.size === signature.length && marker.textSync() === signature;
  }
  function discard() {
    if (!folder.exists) return;
    ensure(owned(), 'ownership');
    if (archive.exists) archive.delete();
    // Never use directory deletion as a substitute for individual file cleanup.
    ensure(folder.list().every((entry) => entry.name === marker.name), 'unexpected files');
    marker.delete();
    if (!folder.list().length) folder.delete();
  }
  return { name, folder, marker, archive, signature, owned, discard };
}

function cleanup() {
  const root = rootDirectory();
  let clear = true;
  if (!root.exists) return true;
  for (const entry of root.list()) {
    if (!(entry instanceof Directory) || !/^\d{4}-\d{2}-\d{2}-/.test(entry.name) || !isAttemptId(entry.name.slice(11))) continue;
    try {
      const space = workspace(root, entry.name);
      if (space.owned()) space.discard();
      else if (space.archive.exists) clear = false;
    } catch { clear = false; }
  }
  return clear;
}

// iOS can finish the picker before delivering its transition back to active.
// After this bounded wait the exporter still requires foreground state and a live signal.
async function waitForDismissal(signal: AbortSignal) {
  if (AppState.currentState !== 'inactive' || signal.aborted) return;
  await new Promise<void>((resolve) => {
    function done() {
      clearTimeout(timer);
      listener.remove();
      signal.removeEventListener('abort', done);
      resolve();
    }
    const timer = setTimeout(done, 3000);
    const listener = AppState.addEventListener('change', (state) => { if (state !== 'inactive') done(); });
    signal.addEventListener('abort', done, { once: true });
  });
}

function temporary(): TemporaryBackup {
  const root = rootDirectory();
  const key = new Date().toISOString().slice(0, 10) + '-' + randomUUID().toLowerCase();
  const { name, folder, marker, archive, signature, owned, discard } = workspace(root, key);
  let created = false;
  return {
    name,
    create() {
      root.create({ idempotent: true, overwrite: false });
      folder.create({ idempotent: false, overwrite: false });
      created = true;
      marker.create({ overwrite: false });
      marker.write(signature);
      ensure(owned(), 'marker');
      archive.create({ overwrite: false });
      const handle = archive.open(FileMode.WriteOnly);
      let length = 0;
      return {
        write(part) {
          ensure(part.length <= bounds.chunk && length + part.length <= bounds.bytes, 'write range');
          handle.writeBytes(part);
          length += part.length;
        },
        close() {
          handle.close();
          ensure(archive.size === length, 'short write');
        },
      };
    },
    open: () => read(archive),
    async choose(signal) {
      ensure(allowed() && foreground(), 'picker');
      let destination: Directory;
      try { destination = await Directory.pickDirectoryAsync(); }
      catch (error) {
        if ((error as { code?: string } | null)?.code === 'ERR_FILE_PICKING_CANCELLED') return null;
        throw error;
      }
      await waitForDismissal(signal);
      if (signal.aborted || !allowed() || !foreground()) return null;
      ensure(destination instanceof Directory && destination.exists && destination.uri.startsWith('file://'), 'folder');
      return async () => {
        ensure(allowed() && foreground() && owned(), 'handoff');
        const output = new File(destination, name);
        ensure(!Paths.info(output.uri).exists, 'occupied');
        await archive.copy(destination, { overwrite: false });
        return read(output);
      };
    },
    discard() { if (created) discard(); },
  };
}

const exporter = createBackupExport({
  allowed, foreground, temporary, cleanup,
  available: () => Paths.availableDiskSpace,
  async library() { return { db: (await openNativeLibrary()).db, open }; },
});

// Serialize the two Files flows through dismissal and cleanup. Preview never opens
// the normal Library and needs no reservation on the reader or the normal writer.
let busy = false;
export const libraryBackup: typeof exporter = {
  cleanup: () => !busy && exporter.cleanup(),
  async run(signal, progress) {
    if (busy) return { status: 'busy', cleanupPending: false };
    busy = true;
    try { return await exporter.run(signal, progress); }
    finally { busy = false; }
  },
};

const active = () => allowed() && foreground();
async function pick(signal: AbortSignal) {
  if (signal.aborted || !active()) return null;
  let file;
  try {
    // Use the throwing overload. The options overload also maps provider errors to cancellation.
    file = await File.pickFileAsync(undefined, '*/*');
  } catch (error) {
    if ((error as { code?: string } | null)?.code === 'ERR_FILE_PICKING_CANCELLED') return null;
    throw error;
  }
  await waitForDismissal(signal);
  if (signal.aborted || !active()) return null;
  ensure(file instanceof File && file.exists && file.uri.startsWith('file://'), 'selection');
  // Preview checks the archive limit before its first read. We own only the read handle.
  return read(file, Number.MAX_SAFE_INTEGER);
}

export const libraryPreview = {
  cleanup() {
    if (busy || !active()) return false;
    try { return clearPreviews(); } catch { return false; }
  },
  async run(signal: AbortSignal, progress: (phase: PreviewPhase) => void): Promise<PreviewResult> {
    if (!allowed()) return { status: 'unavailable', cleanupPending: false };
    if (busy) return { status: 'busy', cleanupPending: false };
    busy = true;
    try {
      return await previewBackup({ active, pick, allocate: allocatePreview, available: () => Paths.availableDiskSpace },
        signal, progress);
    } finally { busy = false; }
  },
};
