import { AppState } from 'react-native';
import { randomUUID } from 'expo-crypto';
import { Directory, File, FileMode, Paths } from 'expo-file-system';
import { backupAllowed as allowed, usingTestLibrary } from '../config/backup-session';
import { isAttemptId } from '../storage/epub-validation';
import { libraryFile, read } from './native-files';
import { openNativeLibrary } from '../storage/native-library';
import { createBackupExport, type TemporaryBackup } from './export';
import { previewBackup, type PreviewPhase, type PreviewResult } from './preview';
import { allocatePreview, clearPreviews } from './preview-storage';
import { bounds, ensure } from './stream';
import { restoreBackup, sampleChecksum, type RestoreOptions, type RestoreStatus } from './restore';

const foreground = () => AppState.currentState === 'active';

// A dedicated cache root never contains Library files or the user's chosen destination.
const rootDirectory = () => new Directory(Paths.cache, usingTestLibrary() ? 'stowaway-test-exports-v1' : 'stowaway-exports-v1');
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
  async library() {
    const { db, root } = await openNativeLibrary();
    return { db, open: path => libraryFile(path, root) };
  },
});

// Serialize the Files flows through dismissal and cleanup. Preview never opens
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
      // Report only after complete verification. Never expose a digest or
      // reuse a previous preview to approve a replacement.
      const testing = usingTestLibrary();
      let matchesSample = false, started = 0, freeMiB = 0;
      const result = await previewBackup({ active, pick,
        allocate(digest) {
          matchesSample = testing && digest === sampleChecksum;
          return allocatePreview();
        },
        available() {
          const free = Paths.availableDiskSpace;
          if (testing) freeMiB = Math.floor(free / 1048576);
          return free;
        },
      }, signal, phase => {
        if (testing && phase === 'checking') started = performance.now();
        progress(phase);
      });
      if (!testing || result.status !== 'verified') return result;
      return { ...result, testReport: { matchesSample, freeMiB, elapsedMs: Math.round(performance.now() - started) } };
    } finally { busy = false; }
  },
};

export const libraryRestore = {
  async run(options: RestoreOptions): Promise<RestoreStatus> {
    if (!allowed()) return 'unavailable';
    if (busy) return 'busy';
    busy = true;
    try { return await restoreBackup(options, active, pick); }
    finally { busy = false; }
  },
};
