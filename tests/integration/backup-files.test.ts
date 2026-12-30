import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppState, Platform } from 'react-native';
import * as audience from '../../src/config/build-audience';
import { libraryBackup } from '../../src/backup/native';
import type { ExportPhase } from '../../src/backup/export';
import { exportLibraryBackup } from '../../src/backup/library';
import { LIMITS } from '../../src/epub-spike/limits';
import { isStoryBusy } from '../../src/importing/ownership';
import { importFile } from '../../src/importing/epub-native';
import { lowWater } from '../fixtures/epub-iphone';
import { openNativeLibrary } from '../../src/storage/native-library';
import { migrate } from '../../src/storage/migrations';
import { compileFixture, createRepository } from '../../src/storage/repository';
import { hostSqlite } from './host-sqlite';
import { Paths, Directory, File, files, handles, directories, copied, picked, reset } from './backup-provider';

jest.mock('expo-file-system', () => jest.requireActual('./backup-provider'));
jest.mock('expo-crypto', () => ({ randomUUID: () => 'aaaaaaaa-1111-4222-9333-cccccccccccc' }));
jest.mock('../../src/config/build-audience', () => ({ __esModule: true, BUILD_AUDIENCE: 'internal-personal' }));
jest.mock('../../src/storage/native-library', () => ({ openNativeLibrary: jest.fn() }));

const originalOS = Platform.OS, originalState = AppState.currentState;
const dbPath = join(tmpdir(), 'stowaway-export-' + randomUUID() + '.db');
const asset = 'assets/' + randomUUID() + '.png', image = readFileSync('assets/harbor.png');
const cache = Paths.cache + '/stowaway-exports-v1';
const temporary = () => Array.from(files.keys()).find((k) => k.startsWith(cache) && k.endsWith('.stowaway'))!;
const picker = Directory.pickDirectoryAsync;
let host: ReturnType<typeof hostSqlite>, baseline: Buffer;
const run = (controller = new AbortController(), progress: (p: ExportPhase) => void = () => {}) =>
  libraryBackup.run(controller.signal, progress);

beforeAll(async () => {
  host = hostSqlite(dbPath);
  await migrate(host.db);
  const repo = createRepository(host.db);
  await repo.seed(await compileFixture(async (s) => createHash('sha256').update(s).digest('hex')),
    { relativePath: asset, byteLength: image.length });
  jest.mocked(openNativeLibrary).mockResolvedValue({ db: host.db } as Awaited<ReturnType<typeof openNativeLibrary>>);
  const parts: Buffer[] = [];
  await exportLibraryBackup(host.db, async () => ({
    size: image.length, read: async (at, n) => image.subarray(at, at + n), close() {},
  }), async (part) => { parts.push(Buffer.from(part)); });
  baseline = Buffer.concat(parts);
});
beforeEach(() => {
  Object.assign(Platform, { OS: 'ios' }); AppState.currentState = 'active';
  Object.assign(audience, { BUILD_AUDIENCE: 'internal-personal' });
  reset(); jest.clearAllMocks();
  files.set(Paths.document + '/' + asset, image);
});
afterEach(() => {
  jest.restoreAllMocks();
  expect(handles.size).toBe(0);
  expect(isStoryBusy('saved')).toBe(false);
  expect(files.get(Paths.document + '/' + asset)).toEqual(image);
});
afterAll(() => {
  host.close(); unlinkSync(dbPath);
  Object.assign(Platform, { OS: originalOS }); AppState.currentState = originalState;
});

test.each([['public', 'ios'], ['unconfigured', 'ios'], ['internal-personal', 'android']])(
  'denies %s on %s before any Library, cache or Files access', async (value, OS) => {
    Object.assign(Platform, { OS }); Object.assign(audience, { BUILD_AUDIENCE: value });
    expect(await run()).toEqual({ status: 'unavailable', cleanupPending: false });
    expect(libraryBackup.cleanup()).toBe(false);
    expect(openNativeLibrary).not.toHaveBeenCalled();
    expect(picker).not.toHaveBeenCalled();
    expect(directories.has(cache)).toBe(false);
  });

test('requires space for both copies plus reserve and verifies the saved fixture with closed handles', async () => {
  Paths.availableDiskSpace = LIMITS.reserve + baseline.length * 2 - 1;
  expect((await run()).status).toBe('space');
  expect(picker).not.toHaveBeenCalled();
  expect(directories.has(cache)).toBe(false);
  Paths.availableDiskSpace++;
  picker.mockImplementationOnce(async () => {
    expect(handles.size).toBe(0);
    expect(files.get(temporary())).toEqual(baseline);
    return new Directory(picked);
  });
  const result = await run();
  expect(result).toMatchObject({ status: 'saved', bytes: baseline.length, cleanupPending: false });
  if (result.status !== 'saved') throw Error('no copy');
  expect(result.name).toMatch(/^Stowaway-\d{4}-\d{2}-\d{2}-aaaaaaaa\.stowaway$/);
  expect(files.get(picked + '/' + result.name)).toEqual(baseline);
  expect(new Directory(cache).list()).toEqual([]);
  const outstanding = new AbortController();
  outstanding.abort();
  expect((await run(outstanding)).status).toBe('cancelled');
  expect(copied).toHaveBeenCalledTimes(1);
  expect((await run()).status).toBe('unconfirmed');
  expect(files.get(picked + '/' + result.name)).toEqual(baseline);
  expect(copied).toHaveBeenCalledTimes(1);
});

test.each(['cancel', 'provider', 'disabled', 'background', 'signal', 'space', 'corrupt'] as const)(
  'never publishes after %s while Files is open', async (mode) => {
    const controller = new AbortController();
    picker.mockImplementationOnce(async () => {
      if (mode === 'cancel') throw { code: 'ERR_FILE_PICKING_CANCELLED' };
      if (mode === 'provider') throw Error('private-folder');
      if (mode === 'disabled') Object.assign(audience, { BUILD_AUDIENCE: 'public' });
      if (mode === 'background') AppState.currentState = 'background';
      if (mode === 'signal') controller.abort();
      if (mode === 'space') Paths.availableDiskSpace = LIMITS.reserve;
      if (mode === 'corrupt') files.get(temporary())!.fill(0);
      return new Directory(picked);
    });
    const status = mode === 'cancel' ? 'no-folder' : mode === 'provider' ? 'picker' : mode === 'space' ? 'space' :
      mode === 'corrupt' ? 'verification' : 'cancelled';
    expect(await run(controller)).toEqual({ status, cleanupPending: false });
    expect(copied).not.toHaveBeenCalled();
    expect(new Directory(cache).list()).toEqual([]);
  });

test.each(['active', 'background', 'cancel'] as const)('waits out a transient inactive picker dismissal before %s', async (next) => {
  const controller = new AbortController();
  const remove = jest.fn();
  let resume!: () => void;
  const waiting = new Promise<void>((resolve) => {
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_, notify) => {
      resume = () => {
        if (next === 'cancel') controller.abort();
        else { AppState.currentState = next; notify(next); }
      };
      resolve();
      return { remove };
    });
  });
  picker.mockImplementationOnce(async () => {
    AppState.currentState = 'inactive';
    return new Directory(picked);
  });
  const task = run(controller);
  await waiting;
  expect(copied).not.toHaveBeenCalled();
  resume();
  expect((await task).status).toBe(next === 'active' ? 'saved' : 'cancelled');
  expect(copied).toHaveBeenCalledTimes(next === 'active' ? 1 : 0);
  expect(remove).toHaveBeenCalledTimes(1);
});

test('refuses to open Files after cancellation or a corrupt private write', async () => {
  const controller = new AbortController();
  expect((await run(controller, (p) => { if (p === 'writing') controller.abort(); })).status).toBe('cancelled');
  const result = await run(undefined, (p) => { if (p === 'checking') files.get(temporary())!.fill(0); });
  expect(result).toEqual({ status: 'verification', cleanupPending: false });
  expect(picker).not.toHaveBeenCalled();
  expect(new Directory(cache).list()).toEqual([]);
});

test.each(['modified', 'failed', 'completed'] as const)('awaits %s copy after backgrounding and leaves the external file alone', async (mode) => {
  const controller = new AbortController();
  copied.mockImplementationOnce(async (uri) => {
    controller.abort(); AppState.currentState = 'background';
    expect(files.get(temporary())).toEqual(baseline);
    if (mode === 'modified') files.get(uri)!.fill(9);
    if (mode === 'failed') throw Error('private');
  });
  const result = await run(controller);
  expect(result.status).toBe(mode === 'completed' ? 'saved' : 'unconfirmed');
  expect(JSON.stringify(result)).not.toContain('private');
  expect(files.get(copied.mock.calls[0]![0])).toEqual(mode === 'modified' ? Buffer.alloc(baseline.length, 9) : baseline);
  expect(new Directory(cache).list()).toEqual([]);
});

test('a cleanup failure leaves a verifiable export, and retry only removes a marked private copy', async () => {
  const remove = jest.spyOn(File.prototype, 'delete').mockImplementationOnce(() => { throw Error('cache locked'); });
  const result = await run();
  expect(result).toMatchObject({ status: 'saved', cleanupPending: true });
  remove.mockRestore();
  const old = temporary(), foreign = cache + '/2020-04-01-' + randomUUID();
  directories.add(foreign);
  files.set(foreign + '/export.owner', Buffer.from('foreign'));
  files.set(foreign + '/unrelated', Buffer.from('keep'));
  expect(libraryBackup.cleanup()).toBe(true);
  expect(files.has(old)).toBe(false);
  expect(files.get(foreign + '/unrelated')?.toString()).toBe('keep');
  expect(files.get(copied.mock.calls[0]![0])).toEqual(baseline);
});

test('the Files adapter reads the retained illustrated EPUB after the provider selection is gone', async () => {
  const path = join(tmpdir(), 'stowaway-illustrated-' + randomUUID() + '.db');
  const bookHost = hostSqlite(path);
  try {
    await migrate(bookHost.db);
    const opened = { db: bookHost.db } as Awaited<ReturnType<typeof openNativeLibrary>>;
    jest.mocked(openNativeLibrary).mockResolvedValueOnce(opened).mockResolvedValueOnce(opened);
    const choice = new File(picked, 'selected.epub'), bytes = Buffer.from(lowWater());
    files.set(choice.uri, bytes);
    File.pickFileAsync.mockResolvedValueOnce(choice);
    expect(await importFile()).toMatchObject({ status: 'published' });
    files.delete(choice.uri);
    const result = await run();
    expect(result).toMatchObject({ status: 'saved', cleanupPending: false });
    const copy = files.get(copied.mock.calls[0]![0])!;
    expect(copy.includes(bytes)).toBe(true);
    expect(copy.includes(image)).toBe(true);
    expect(copy.includes('private-folder')).toBe(false);
  } finally { bookHost.close(); unlinkSync(path); }
}, 30000);

test('never adopts an occupied, unmarked private directory or a missing fixture', async () => {
  const key = new Date().toISOString().slice(0, 10) + '-aaaaaaaa-1111-4222-9333-cccccccccccc';
  const occupied = cache + '/' + key;
  directories.add(cache); directories.add(occupied);
  files.set(occupied + '/other', Buffer.from('private'));
  expect((await run()).status).toBe('export');
  expect(files.get(occupied + '/other')?.toString()).toBe('private');
  expect(directories.has(occupied)).toBe(true);
  files.delete(occupied + '/other'); directories.delete(occupied);
  files.delete(Paths.document + '/' + asset);
  try { expect((await run()).status).toBe('export'); }
  finally { files.set(Paths.document + '/' + asset, image); }
  expect(picker).not.toHaveBeenCalled();
  expect(new Directory(cache).list()).toEqual([]);
});
