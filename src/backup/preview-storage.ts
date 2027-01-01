import { randomUUID } from 'expo-crypto';
import { Directory, File, FileMode, Paths, type FileHandle } from 'expo-file-system';
import { openDatabaseAsync } from 'expo-sqlite';
import { usingTestLibrary } from '../config/backup-session';
import { isAttemptId } from '../storage/epub-validation';
import type { StageFiles } from './files';
import type { BackupStage } from './library';
import { bounds, ensure } from './stream';

const root = () => new Directory(Paths.cache, usingTestLibrary() ? 'stowaway-test-previews-v1' : 'stowaway-previews-v1');
const database = 'preview.db';
const sqliteFiles = [database, database + '-wal', database + '-shm', database + '-journal'];
const inUse = new Set<string>();

// Logical file names are keys only. Keep all staged bytes in one private file so even
// interrupted cleanup has a fixed list of names independent of the selected backup.
function payloads(handle: FileHandle): StageFiles {
  const dirs = new Set<string>();
  const ranges = new Map<string, { start: number; size: number }>();
  let end = 0, writing = false;
  const kind: StageFiles['kind'] = path => dirs.has(path) ? 'directory' : ranges.has(path) ? 'file' : 'missing';
  return {
    kind,
    createDirectory(path) {
      ensure(kind(path) === 'missing', 'directory collision');
      dirs.add(path);
    },
    create(path) {
      ensure(!writing && kind(path) === 'missing' && dirs.has(path.slice(0, path.lastIndexOf('/'))), 'payload collision');
      const start = end;
      handle.offset = end;
      writing = true;
      return {
        write(chunk) {
          ensure(writing && !ranges.has(path) && chunk.length <= bounds.chunk && end + chunk.length <= bounds.bytes, 'payload');
          handle.writeBytes(chunk);
          end += chunk.length;
        },
        close() {
          ensure(writing && !ranges.has(path) && handle.size === end, 'payload size');
          ranges.set(path, { start, size: end - start });
          writing = false;
        },
      };
    },
    async open(path) {
      const range = ranges.get(path);
      ensure(range && !writing && handle.size === end, 'payload unavailable');
      const { start, size } = range;
      let closed = false;
      return {
        size,
        async read(at, n) {
          ensure(!closed && !writing && Number.isSafeInteger(at) && at >= 0 &&
            Number.isSafeInteger(n) && n >= 0 && n <= bounds.chunk && at + n <= size, 'payload range');
          if (!n) return new Uint8Array(0);
          handle.offset = start + at;
          const data = handle.readBytes(n);
          ensure(data.length === n, 'short payload');
          return data;
        },
        close() { closed = true; },
      };
    },
  };
}

function workspace(id: string) {
  ensure(isAttemptId(id), 'preview ID');
  const folder = new Directory(root(), id);
  const marker = new File(folder, 'preview.owner'), data = new File(folder, 'payloads');
  const signature = 'Stowaway Library preview v1\n' + id;
  const owned = () => marker.exists && marker.size === signature.length && marker.textSync() === signature;
  function discard() {
    if (!folder.exists) return;
    ensure(!inUse.has(id) && owned(), 'preview ownership');
    const names = [...sqliteFiles, data.name];
    const entries = folder.list();
    ensure(entries.every(e => e instanceof File && (e.name === marker.name || names.includes(e.name))), 'foreign files');
    for (const name of names) {
      const file = new File(folder, name);
      if (file.exists) file.delete();
    }
    ensure(folder.list().every(e => e.name === marker.name), 'preview cleanup');
    marker.delete();
    if (!folder.list().length) folder.delete();
  }
  return { folder, marker, data, signature, owned, discard };
}

export function clearPreviews() {
  const parent = root();
  if (!parent.exists) return true;
  let clear = true;
  for (const entry of parent.list()) {
    if (!(entry instanceof Directory) || !isAttemptId(entry.name)) continue;
    try {
      // A stop just before creation or after marker removal can leave an empty folder.
      // There is no private data to clear and no ownership proof for deleting it.
      if (entry.list().length) workspace(entry.name).discard();
    } catch { clear = false; }
  }
  return clear;
}

export async function allocatePreview(): Promise<BackupStage & { close(): Promise<void> }> {
  const id = randomUUID().toLowerCase();
  const space = workspace(id);
  root().create({ idempotent: true, overwrite: false });
  space.folder.create({ idempotent: false, overwrite: false });
  ensure(!space.folder.list().length && !inUse.has(id), 'occupied preview');
  // A file-backed database lets Expo's separate transaction connections see this stage.
  const db = await openDatabaseAsync(database, { useNewConnection: true }, space.folder.uri);
  inUse.add(id);
  let handle: FileHandle | undefined, files: StageFiles | undefined;
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    // Keep the path protected until restart if either native close fails.
    try { handle?.close(); } finally { await db.closeAsync(); }
    inUse.delete(id);
  }
  return {
    db, close,
    get files() { ensure(files, 'unclaimed preview'); return files; },
    documentsEmpty: () => space.folder.list().every(e => e instanceof File && sqliteFiles.includes(e.name)),
    claim() {
      space.data.create({ overwrite: false });
      space.marker.create({ overwrite: false });
      space.marker.write(space.signature);
      ensure(space.owned(), 'preview marker');
      handle = space.data.open(FileMode.ReadWrite);
      files = payloads(handle);
    },
    async discard() { await close(); space.discard(); },
  };
}
