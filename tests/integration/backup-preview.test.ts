import { createHash, randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppState, Platform } from 'react-native';
import { openDatabaseAsync, type SQLiteDatabase } from 'expo-sqlite';
import { libraryBackup, libraryPreview } from '../../src/backup/native';
import type { PreviewPhase } from '../../src/backup/preview';
import { bounds } from '../../src/backup/stream';
import * as audience from '../../src/config/build-audience';
import { LIMITS } from '../../src/epub-spike/limits';
import { importFile } from '../../src/importing/epub-native';
import { openNativeLibrary } from '../../src/storage/native-library';
import { migrate } from '../../src/storage/migrations';
import { lowWater } from '../fixtures/epub-iphone';
import { hostSqlite } from './host-sqlite';
import { Paths, Directory, File, files, handles, directories, copied, picked, reset } from './backup-provider';

jest.mock('expo-file-system', () => jest.requireActual('./backup-provider'));
jest.mock('expo-crypto', () => ({ randomUUID: () => 'aaaaaaaa-1111-4222-9333-cccccccccccc' }));
jest.mock('expo-sqlite', () => ({ openDatabaseAsync: jest.fn() }));
jest.mock('../../src/config/build-audience', () => ({ __esModule: true, BUILD_AUDIENCE: 'internal-personal' }));
jest.mock('../../src/storage/native-library', () => ({ openNativeLibrary: jest.fn() }));

const originalOS = Platform.OS, originalState = AppState.currentState;
const root = Paths.cache + '/stowaway-previews-v1', id = 'aaaaaaaa-1111-4222-9333-cccccccccccc';
const folder = root + '/' + id, dbFile = folder + '/preview.db', data = folder + '/payloads';
const owner = folder + '/preview.owner', signature = Buffer.from('Stowaway Library preview v1\n' + id);
const selection = new File(picked, 'private name.stowaway'), picker = File.pickFileAsync;
const open = jest.mocked(openDatabaseAsync);
const run = (controller = new AbortController(), progress: (phase: PreviewPhase) => void = () => {}) =>
  libraryPreview.run(controller.signal, progress);
const dbPath = () => join(tmpdir(), 'stowaway-preview-' + randomUUID() + '.db');
const closed = jest.fn();
let backup: Buffer;
let inject: (db: ReturnType<typeof hostSqlite>['db']) => Promise<void>;

beforeAll(async () => {
  reset();
  Object.assign(Platform, { OS: 'ios' }); AppState.currentState = 'active';
  const path = dbPath(), source = hostSqlite(path);
  try {
    await migrate(source.db);
    jest.mocked(openNativeLibrary).mockResolvedValue({ db: source.db } as Awaited<ReturnType<typeof openNativeLibrary>>);
    const book = new File(picked, 'selected.epub');
    files.set(book.uri, Buffer.from(lowWater()));
    picker.mockResolvedValueOnce(book);
    expect(await importFile()).toMatchObject({ status: 'published' });
    files.delete(book.uri);
    expect(await libraryBackup.run(new AbortController().signal, jest.fn())).toMatchObject({ status: 'saved' });
    backup = files.get(copied.mock.calls[0]![0])!;
  } finally { source.close(); unlinkSync(path); }
}, 30000);

beforeEach(() => {
  reset(); jest.clearAllMocks();
  Object.assign(Platform, { OS: 'ios' }); AppState.currentState = 'active';
  Object.assign(audience, { BUILD_AUDIENCE: 'internal-personal' });
  files.set(selection.uri, Buffer.from(backup));
  files.set(Paths.document + '/stowaway-s2a/private', Buffer.from('untouched'));
  picker.mockResolvedValue(selection);
  inject = async () => {};
  open.mockImplementation(async (name, options, uri) => {
    if (name !== 'preview.db' || options?.useNewConnection !== true || uri !== folder) throw Error('unsafe database');
    const path = dbPath(), scratch = hostSqlite(path);
    files.set(dbFile, Buffer.from('simulated db'));
    await inject(scratch.db);
    return { ...scratch.db, async closeAsync() {
      scratch.close(); unlinkSync(path); closed();
    } } as SQLiteDatabase;
  });
});
afterEach(() => {
  jest.restoreAllMocks();
  expect(handles.size).toBe(0);
  expect(closed.mock.calls.length).toBe(open.mock.calls.length);
  expect(openNativeLibrary).not.toHaveBeenCalled();
  expect(copied).not.toHaveBeenCalled();
  expect(files.has(selection.uri)).toBe(true);
  expect(files.get(Paths.document + '/stowaway-s2a/private')!.toString()).toBe('untouched');
});
afterAll(() => { Object.assign(Platform, { OS: originalOS }); AppState.currentState = originalState; });

test('checks a Files export with retained EPUB and shared images, returns counts only after closing the private stage', async () => {
  const phases: PreviewPhase[] = [];
  const result = await run(undefined, p => phases.push(p));
  expect(phases).toEqual(['choosing', 'checking', 'validating', 'counting']);
  expect(picker).toHaveBeenCalledWith(undefined, '*/*');
  expect(result).toEqual({ status: 'verified', cleanupPending: false, bytes: backup.length,
    counts: { stories: 0, editions: 1, listed: 3, available: 3, readCount: 0,
      positions: 0, unlisted: 0, images: 1, reading: 0, style: 0 } });
  expect(files.get(selection.uri)).toEqual(backup);
  expect(new Directory(root).list()).toEqual([]);
  expect(closed).toHaveBeenCalledTimes(1);
}, 20000);

test.each([['public', 'ios'], ['unconfigured', 'ios'], ['internal-personal', 'android']])(
  'denies %s on %s before Files or scratch work', async (value, OS) => {
    Object.assign(Platform, { OS }); Object.assign(audience, { BUILD_AUDIENCE: value });
    expect(await run()).toEqual({ status: 'unavailable', cleanupPending: false });
    expect(libraryPreview.cleanup()).toBe(false);
    expect(picker).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

test.each(['cancel', 'denied', 'background', 'revoked', 'multiple', 'missing'] as const)(
  'dismissal with %s never opens a stage or exposes provider details', async mode => {
    picker.mockImplementationOnce(async () => {
      if (mode === 'cancel') throw { code: 'ERR_FILE_PICKING_CANCELLED' };
      if (mode === 'denied') throw Error('private provider detail');
      if (mode === 'background') AppState.currentState = 'background';
      if (mode === 'revoked') Object.assign(audience, { BUILD_AUDIENCE: 'public' });
      if (mode === 'multiple') return [selection, selection] as unknown as File;
      if (mode === 'missing') return new File(picked, 'missing');
      return selection;
    });
    const cancelled = ['cancel', 'background', 'revoked'].includes(mode);
    expect(await run()).toEqual({ status: cancelled ? 'cancelled' : 'picker', cleanupPending: false });
    expect(open).not.toHaveBeenCalled();
  });

test('locks both backup operations and clearance while awaiting a picker, then releases on cancellation', async () => {
  const controller = new AbortController();
  const first = run(controller);
  expect((await run()).status).toBe('busy');
  expect((await libraryBackup.run(controller.signal, jest.fn())).status).toBe('busy');
  expect(libraryPreview.cleanup()).toBe(false);
  controller.abort();
  expect((await first).status).toBe('cancelled');
  expect(libraryPreview.cleanup()).toBe(true);
  expect(open).not.toHaveBeenCalled();
});

test.each(['damage', 'version', 'space', 'space-after-hash', 'size', 'short'] as const)(
  '%s fails before allocation', async mode => {
    const bytes = files.get(selection.uri)!;
    if (mode === 'damage') bytes[0] = 1;
    if (mode === 'version') {
      bytes[bytes.indexOf(',1,7]') + 1] = 50;
      createHash('sha256').update(bytes.subarray(0, -32)).digest().copy(bytes, bytes.length - 32);
    }
    if (mode === 'space') Paths.availableDiskSpace = LIMITS.reserve + bytes.length * 2 - 1;
    if (mode === 'size') {
      jest.spyOn(selection, 'size', 'get').mockReturnValue(bounds.bytes + 1);
      const start = selection.open.bind(selection);
      jest.spyOn(selection, 'open').mockImplementation(mode => ({ ...start(mode), size: bounds.bytes + 1 }));
    }
    const result = await run(undefined, phase => {
      if (mode === 'space-after-hash' && phase === 'validating') Paths.availableDiskSpace = LIMITS.reserve;
      if (mode === 'short' && phase === 'checking') files.set(selection.uri, bytes.subarray(0, 5));
    });
    expect(result).toEqual({ status: mode.startsWith('space') ? 'space' : mode === 'size' ? 'size' : 'invalid', cleanupPending: false });
    expect(open).not.toHaveBeenCalled();
  });

test.each(['changed', 'forged', 'cancel', 'count', 'late-cancel', 'close', 'payload'] as const)(
  '%s after checksum returns no preview, closes SQLite and discards private files', async mode => {
    const controller = new AbortController();
    const bytes = files.get(selection.uri)!;
    if (mode === 'close' || mode === 'payload') {
      const start = File.prototype.open;
      jest.spyOn(File.prototype, 'open').mockImplementation(function (this: File, flag) {
        const handle = start.call(this, flag);
        if (mode === 'close' && this.uri === selection.uri) {
          const close = handle.close;
          handle.close = () => { close(); throw Error('private detail'); };
        }
        if (mode === 'payload' && this.uri === data) {
          const read = handle.readBytes.bind(handle);
          handle.readBytes = n => { const chunk = read(n); chunk.fill(0); return chunk; };
        }
        return handle;
      });
    }
    if (mode === 'forged') {
      bytes[bytes.length - 33] = bytes[bytes.length - 33]! ^ 1;
      createHash('sha256').update(bytes.subarray(0, -32)).digest().copy(bytes, bytes.length - 32);
    }
    inject = async db => {
      if (mode === 'cancel') controller.abort();
      if (mode === 'count') {
        const query = db.getFirstAsync;
        db.getFirstAsync = (sql, ...args) => {
          if (sql.includes('AS readCount')) throw Error('private storage error');
          return query(sql, ...args);
        };
      }
    };
    const result = await run(controller, p => {
      if (mode === 'changed' && p === 'validating') bytes.fill(0);
      if (mode === 'late-cancel' && p === 'counting') controller.abort();
    });
    const status = mode.includes('cancel') ? 'cancelled' : mode === 'count' ? 'storage' : mode === 'close' ? 'picker' : 'invalid';
    expect(result).toEqual({ status, cleanupPending: false });
    expect(closed).toHaveBeenCalledTimes(1);
    expect(new Directory(root).list()).toEqual([]);
  }, 20000);

test.each(['folder', 'database', 'file'] as const)('never adopts or clears an occupied %s', async mode => {
  if (mode === 'folder') { directories.add(root); directories.add(folder); files.set(dbFile, Buffer.from('foreign')); }
  inject = async db => {
    if (mode === 'database') await db.execAsync('CREATE TABLE existing(id TEXT)');
    if (mode === 'file') files.set(data, Buffer.from('foreign'));
  };
  expect((await run()).status).toBe('storage');
  expect(open).toHaveBeenCalledTimes(mode === 'folder' ? 0 : 1);
  expect(files.has(owner)).toBe(false);
  expect(libraryPreview.cleanup()).toBe(false);
  expect(files.has(dbFile)).toBe(true);
  if (mode === 'file') expect(files.get(data)?.toString()).toBe('foreign');
});

test('a stop after marker removal leaves no data to clear and no authority to delete the empty folder', () => {
  directories.add(root); directories.add(folder);
  expect(libraryPreview.cleanup()).toBe(true);
  expect(directories.has(folder)).toBe(true);
});

test('explicit retry cleans only a marked inactive workspace, preserving unrecognized contents and Files', async () => {
  let during: boolean | undefined;
  const result = await run(undefined, phase => {
    if (phase !== 'counting') return;
    during = libraryPreview.cleanup();
    files.set(folder + '/.hidden', Buffer.from('foreign'));
    for (const suffix of ['-wal', '-shm', '-journal']) files.set(dbFile + suffix, Buffer.from('sidecar'));
  });
  expect(result).toMatchObject({ status: 'verified', cleanupPending: true });
  expect(during).toBe(false);
  expect(libraryPreview.cleanup()).toBe(false);
  expect(files.get(folder + '/.hidden')?.toString()).toBe('foreign');
  files.delete(folder + '/.hidden');
  expect(files.get(owner)).toEqual(signature);
  files.set(owner, Buffer.from('wrong'));
  expect(libraryPreview.cleanup()).toBe(false);
  expect(files.has(data)).toBe(true);
  files.set(owner, signature);
  expect(libraryPreview.cleanup()).toBe(true);
  expect(new Directory(root).list()).toEqual([]);
  expect(files.get(selection.uri)).toEqual(backup);
}, 20000);
