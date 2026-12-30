import { Directory, File, FileMode, Paths } from 'expo-file-system';
import { openDatabaseAsync } from 'expo-sqlite';
import { checkpoint, context, LIMITS } from '../epub-spike/limits';
import { isAttemptId } from '../storage/epub-validation';
import { generationName, location } from '../storage/library-location';
import type { StageFiles } from './files';
import type { BackupStage } from './library';
import { checkPayloadPath, read } from './native-files';
import { bounds, ensure } from './stream';

const sidecars = [generationName, generationName + '-wal', generationName + '-shm', generationName + '-journal'];
function directoryPath(path: string) {
  if (path === 'assets' || path === 'source-assets' || path === 'epub') return;
  const parts = path.split('/');
  ensure(parts.length === 2 && parts[0] === 'epub' && parts[1] && isAttemptId(parts[1]), 'package directory');
}
function filePath(path: string) {
  const marker = '/stowaway-v1.owner';
  if (path.startsWith('epub/') && path.endsWith(marker)) {
    const parent = path.slice(0, -marker.length);
    ensure(parent !== 'epub', 'owner path');
    directoryPath(parent);
  } else checkPayloadPath(path);
}

export function generationFiles(root: Directory): StageFiles {
  function kind(path: string) {
    if (path.startsWith('epub/') && path.split('/').length === 2) directoryPath(path);
    else filePath(path);
    const info = Paths.info(Paths.join(root.uri, path));
    if (!info.exists) return 'missing';
    ensure(typeof info.isDirectory === 'boolean', 'file kind');
    return info.isDirectory ? 'directory' : 'file';
  }
  return {
    kind,
    async open(path) { filePath(path); return read(new File(root, path), LIMITS.archive); },
    createDirectory(path) {
      directoryPath(path);
      if (path.startsWith('epub/')) new Directory(root, 'epub').create({ idempotent: true, overwrite: false });
      new Directory(root, path).create({ idempotent: false, overwrite: false });
    },
    create(path) {
      filePath(path);
      const file = new File(root, path);
      file.create({ overwrite: false });
      const handle = file.open(FileMode.WriteOnly);
      let length = 0;
      return {
        write(bytes) {
          ensure(bytes.length <= bounds.chunk && length + bytes.length <= LIMITS.archive, 'write size');
          handle.writeBytes(bytes);
          length += bytes.length;
        },
        close() { handle.close(); ensure(file.size === length, 'short write'); },
      };
    },
  };
}

export async function allocateGeneration(id: string, register: () => Promise<void>):
Promise<BackupStage & { close(): Promise<void> }> {
  const space = location(id);
  space.parent.create({ idempotent: true, overwrite: false });
  space.folder.create({ idempotent: false, overwrite: false });
  ensure(!space.folder.list().length, 'occupied root');
  space.documents.create({ idempotent: false, overwrite: false });
  const db = await openDatabaseAsync(generationName, { useNewConnection: true }, space.folder.uri);
  let closing: Promise<void> | undefined;
  const close = () => closing ??= db.closeAsync();
  return {
    db, files: generationFiles(space.documents), close,
    documentsEmpty: () => space.documents.list().length === 0 && space.folder.list().every(entry =>
      entry instanceof Directory ? entry.name === 'documents' : sidecars.includes(entry.name)),
    async claim() {
      space.marker.create({ overwrite: false });
      space.marker.write(space.signature);
      ensure(space.owned(), 'ownership');
      await register();
    },
    // The restore coordinator removes files only after closing all handles and
    // resolving ownership from the durable selector, even when decoding failed.
    discard: close,
  };
}

// Called only for the durable pending ID under the exclusive Library lease.
// Do not scan other generations or ever recursively delete a directory.
export async function discardGeneration(id: string) {
  const { folder, documents, marker, owned } = location(id);
  if (!folder.exists) {
    ensure(!Paths.info(folder.uri).exists, 'unexpected root');
    return;
  }
  if (!folder.list().length) return;
  ensure(owned(), 'unmarked generation');
  const files: File[] = [], dirs: Directory[] = [];
  const ctx = context();
  async function collect(dir: Directory, prefix: string) {
    for (const entry of dir.list()) {
      await checkpoint(ctx, 'resource');
      const path = prefix + entry.name;
      if (entry instanceof Directory) {
        directoryPath(path);
        await collect(entry, path + '/');
      } else {
        filePath(path);
        files.push(entry);
      }
    }
    dirs.push(dir);
  }
  for (const entry of folder.list()) {
    if (entry instanceof Directory && entry.name === documents.name) await collect(documents, '');
    else if (entry instanceof File && sidecars.includes(entry.name)) files.push(entry);
    else ensure(entry instanceof File && entry.name === marker.name, 'foreign file');
  }
  ensure(owned(), 'ownership changed');
  for (const file of files) {
    await checkpoint(ctx, 'resource');
    file.delete();
  }
  for (const dir of dirs) {
    await checkpoint(ctx, 'resource');
    ensure(!dir.list().length, 'unexpected directory contents');
    dir.delete();
  }
  ensure(folder.list().every(entry => entry.name === marker.name), 'foreign entry');
  marker.delete();
  if (!folder.list().length) folder.delete();
}
