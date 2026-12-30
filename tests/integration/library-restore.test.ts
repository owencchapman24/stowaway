import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppState, Platform } from 'react-native';
import { openDatabaseAsync, type SQLiteDatabase } from 'expo-sqlite';
import { libraryBackup, libraryPreview, libraryRestore } from '../../src/backup/native';
import type { RestoreOptions, RestorePhase } from '../../src/backup/restore';
import { checkLiveRows } from '../../src/backup/verify-restore';
import * as audience from '../../src/config/build-audience';
import { epubBookId, epubChapterId } from '../../src/domain/epub';
import { LIMITS } from '../../src/epub-spike/limits';
import { serializeWrites, suspendWrites } from '../../src/storage/database';
import { importFile, nativeEpubImporter } from '../../src/importing/epub-native';
import { beginLibraryWork, isStoryBusy } from '../../src/importing/ownership';
import { generations, originalName, generationName, location } from '../../src/storage/library-location';
import { legacy, selection, selectLibrary } from '../../src/storage/library-selection';
import { libraryRoot, storageRevision } from '../../src/storage/library-session';
import { bundledFixture, openNativeLibrary } from '../../src/storage/native-library';
import { migrate } from '../../src/storage/migrations';
import { createRepository } from '../../src/storage/repository';
import { lowWater } from '../fixtures/epub-iphone';
import { hostSqlite } from './host-sqlite';
import { Paths, File, files, handles, directories, picked, copied, reset } from './backup-provider';

jest.mock('expo-file-system', () => jest.requireActual('./backup-provider'));
jest.mock('expo-crypto', () => ({
  randomUUID: () => jest.requireActual('node:crypto').randomUUID(),
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  digestStringAsync: async (_: string, value: string) => jest.requireActual('node:crypto').createHash('sha256').update(value).digest('hex'),
}));
jest.mock('expo-sqlite', () => ({ openDatabaseAsync: jest.fn() }));
jest.mock('../../src/config/build-audience', () => ({ __esModule: true, BUILD_AUDIENCE: 'internal-personal' }));
jest.mock('../../src/storage/files', () => ({
  stageBundledImage: async (path: string | null) => ({
    relativePath: path ?? 'assets/00000000-0000-4000-8000-000000000001.png',
    byteLength: jest.requireActual('node:fs').statSync('assets/harbor.png').size,
  }),
}));

const originalOS = Platform.OS, originalState = AppState.currentState;
const root = Paths.document + '/' + generations;
const disk = new Map<string, string>(), live = new Set<() => void>();
const original = 'file:///sqlite/' + originalName;
const asset = 'assets/00000000-0000-4000-8000-000000000001.png';
const image = readFileSync('assets/harbor.png'), book = Buffer.from(lowWater());
const id = epubBookId(createHash('sha256').update(book).digest('hex')), chapter = epubChapterId(id, 1);
const selectionFile = new File(picked, 'synthetic.stowaway');
const story = { id: 'spacebattles:thread:9001', source: 'spacebattles' as const, threadId: '9001',
  title: 'A synthetic log', author: 'Generated', sourceUrl: 'https://forums.spacebattles.com/threads/9001/', categoryId: '9' };
let backup: Buffer, replacement: Buffer;
let fault: 'rollback' | 'after' | 'ambiguous' | undefined;
let candidate = '';
const open = jest.mocked(openDatabaseAsync);

function boot() {
  Object.assign(Platform, { OS: 'ios' }); AppState.currentState = 'active';
  Object.assign(audience, { BUILD_AUDIENCE: 'internal-personal' });
}

async function exportCopy() {
  expect(await libraryBackup.run(new AbortController().signal, jest.fn())).toMatchObject({ status: 'saved' });
  return files.get(copied.mock.calls.at(-1)![0])!;
}

async function coldOpen() {
  let fresh!: typeof openNativeLibrary;
  jest.isolateModules(() => {
    fresh = (jest.requireActual('../../src/storage/native-library') as typeof import('../../src/storage/native-library')).openNativeLibrary;
  });
  return fresh();
}

beforeAll(async () => {
  boot(); reset({ restore: true });
  files.set(Paths.document + '/' + asset, image);
  files.set(Paths.document + '/stowaway-s2a/private', Buffer.from('keep'));
  open.mockImplementation(async (name, options, directory) => {
    const key = (directory ?? 'file:///sqlite') + '/' + name;
    if (key !== original && !(directory?.startsWith(root + '/') && name === generationName) &&
      !(directory?.startsWith(Paths.cache + '/stowaway-previews-v1/') && name === 'preview.db')) throw Error('unexpected path');
    if (directory && options?.useNewConnection !== true) throw Error('shared connection');
    if (!disk.has(key)) {
      disk.set(key, join(tmpdir(), 'stowaway-restore-' + randomUUID() + '.db'));
      if (directory) files.set(key, Buffer.from('simulated SQLite'));
    }
    if (name === generationName) candidate = directory!;
    const host = hostSqlite(disk.get(key)!);
    live.add(host.close);
    if (key === original && options?.useNewConnection) {
      const transaction = host.db.withExclusiveTransactionAsync;
      host.db.withExclusiveTransactionAsync = async work => {
        if (fault === 'rollback') { fault = undefined; host.failNextCommit(); }
        await transaction(work);
        if (fault === 'after' || fault === 'ambiguous') {
          if (fault === 'ambiguous') host.db.getFirstAsync = async () => { throw Error('readback failed'); };
          fault = undefined;
          throw Error('commit then reject');
        }
      };
    }
    return Object.assign(host.db, { async closeAsync() {
      if (!live.delete(host.close)) throw Error('double close');
      host.close();
    } }) as SQLiteDatabase;
  });
  const { storage: { repository: repo } } = await openNativeLibrary();
  const file = new File(picked, 'synthetic.epub');
  files.set(file.uri, book);
  File.pickFileAsync.mockResolvedValueOnce(file);
  expect(await importFile()).toMatchObject({ status: 'published' });
  files.delete(file.uri);
  await repo.commitInitialManifest(story, { state: 'COMPLETE', entries: [
    { title: 'Entry', postId: '101', url: 'https://forums.spacebattles.com/posts/101/' },
  ] });
  await repo.setEntryRead(story.id, '101', true);
  await repo.saveAppStyle('classic');
  await repo.savePreferences({ font: 'charter', theme: 'paper', fontSize: 22 });
  const c = (await repo.getChapter(chapter))!;
  await repo.saveLocator({ chapterId: chapter, contentHash: c.contentHash, blockId: c.blockIds[1]!,
    offset: 3.5, progression: .25, expandedSpoilers: [] });
  backup = await exportCopy();
  await repo.setEntryRead(story.id, '101', false);
  replacement = await exportCopy();
  expect(replacement.length).toEqual(backup.length);
  expect(replacement.equals(backup)).toBe(false);
}, 30000);

beforeEach(async () => {
  boot(); fault = undefined; candidate = '';
  Paths.availableDiskSpace = 2 ** 30;
  const repo = (await openNativeLibrary()).storage.repository;
  await repo.saveAppStyle('stowaway');
  await repo.setEntryRead(story.id, '101', false);
  files.set(selectionFile.uri, Buffer.from(backup));
  File.pickFileAsync.mockReset().mockResolvedValue(selectionFile);
});
afterEach(() => {
  expect(isStoryBusy(story.id)).toBe(false);
  expect(handles.size).toBe(0);
  expect(files.has(selectionFile.uri)).toBe(true);
  expect(files.get(Paths.document + '/' + asset)?.equals(image)).toBe(true);
  expect(files.get(Paths.document + '/stowaway-s2a/private')!.toString()).toBe('keep');
  expect(live.size).toBe(1);
});
afterAll(() => {
  for (const close of live) close();
  for (const path of disk.values()) unlinkSync(path);
  Object.assign(Platform, { OS: originalOS }); AppState.currentState = originalState;
});

const run = (overrides: Partial<RestoreOptions> = {}) => libraryRestore.run({
  signal: new AbortController().signal, progress() {}, confirm: async () => 'replace', ...overrides,
});

test.each([['public', 'ios'], ['internal-personal', 'android'], ['unconfigured', 'ios']])(
  'denies %s %s before file selection', async (value, OS) => {
    Object.assign(audience, { BUILD_AUDIENCE: value }); Object.assign(Platform, { OS });
    expect(await run()).toBe('unavailable');
    expect(File.pickFileAsync).not.toHaveBeenCalled();
  });

test('honors active readers and rejects overlapping backup, preview and setting writes through confirmation', async () => {
  const release = beginLibraryWork()!;
  try { expect(await run()).toBe('busy'); } finally { release(); }
  expect(File.pickFileAsync).not.toHaveBeenCalled();
  const previous = await openNativeLibrary();
  const results: string[] = [];
  const confirm: RestoreOptions['confirm'] = async () => {
    results.push(await run(), (await libraryBackup.run(new AbortController().signal, jest.fn())).status,
      (await libraryPreview.run(new AbortController().signal, jest.fn())).status);
    await previous.storage.repository.saveAppStyle('classic').catch(() => results.push('blocked'));
    return 'cancel';
  };
  expect(await run({ confirm })).toBe('cancelled');
  expect(results).toEqual(['busy', 'busy', 'busy', 'blocked']);
  expect(candidate).toBe('');
  expect(await openNativeLibrary()).toBe(previous);
  expect(await previous.storage.repository.getAppStyle()).toBe('stowaway');
}, 20000);

test.each(['changed', 'space', 'background', 'permission', 'cancel'] as const)(
  'refuses %s after showing the verified counts and before creating permanent files', async mode => {
    const controller = new AbortController(), previous = await openNativeLibrary();
    const confirm = jest.fn<ReturnType<RestoreOptions['confirm']>, Parameters<RestoreOptions['confirm']>>(async () => {
      if (mode === 'changed') files.set(selectionFile.uri, replacement);
      if (mode === 'space') Paths.availableDiskSpace = LIMITS.reserve;
      if (mode === 'permission') Object.assign(audience, { BUILD_AUDIENCE: 'public' });
      if (mode === 'background') AppState.currentState = 'background';
      if (mode === 'cancel') controller.abort();
      return 'replace';
    });
    expect(await run({ confirm, signal: controller.signal })).toBe(mode === 'changed' ? 'invalid' : mode === 'space' ? 'space' : 'cancelled');
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ editions: 1, stories: 1, readCount: 1, positions: 1 }), backup.length);
    expect(candidate).toBe('');
    expect(await openNativeLibrary()).toBe(previous);
    expect(await previous.storage.repository.getAppStyle()).toBe('stowaway');
  }, 20000);

test.each(['missing', 'raster', 'marker', 'database', 'rollback', 'late-cancel'] as const)(
  'preserves the original on %s during reopen or final commit', async mode => {
    const previous = await openNativeLibrary(), controller = new AbortController();
    const revision = storageRevision();
    const result = await run({ signal: controller.signal, progress(phase) {
      if (phase === 'reopening') {
        if (mode === 'missing') files.delete(candidate + '/' + generationName);
        if (mode === 'raster') files.get(candidate + '/documents/' + asset)!.fill(0);
        if (mode === 'marker') files.get([...files.keys()].find(k => k.startsWith(candidate) && k.endsWith('.owner') &&
          k.includes('/epub/'))!)!.fill(0);
        if (mode === 'database') {
          const edit = hostSqlite(disk.get(candidate + '/' + generationName)!);
          try { void edit.db.execAsync("UPDATE settings SET value='stowaway' WHERE key='app-style'"); } finally { edit.close(); }
        }
      }
      if (phase === 'switching' && mode === 'rollback') fault = 'rollback';
      if (phase === 'switching' && mode === 'late-cancel') controller.abort();
    } });
    expect(result).toBe(mode === 'late-cancel' ? 'cancelled' : 'storage');
    expect(candidate).toBeTruthy();
    expect(directories.has(candidate)).toBe(false);
    expect(storageRevision()).toBe(revision);
    expect(await openNativeLibrary()).toBe(previous);
    expect(await previous.storage.repository.getAppStyle()).toBe('stowaway');
    await previous.storage.repository.saveAppStyle('classic');
    expect(files.get(selectionFile.uri)?.equals(backup)).toBe(true);
  }, 30000);

test.each(['owned', 'foreign'] as const)('cold open ignores an interrupted %s candidate and keeps unrelated files on retry', async mode => {
  const current = await openNativeLibrary();
  const control = hostSqlite(disk.get(original)!);
  const name = randomUUID(), stage = location(name);
  const from = await selection(control.db);
  const pending = { active: current.id, pending: name };
  try { expect(await selectLibrary(control.db, from, pending)).toEqual(pending); } finally { control.close(); }
  stage.parent.create({ idempotent: true, overwrite: false });
  stage.folder.create({ overwrite: false });
  stage.marker.create({ overwrite: false });
  stage.marker.write(stage.signature);
  stage.documents.create({ overwrite: false });
  stage.database.create({ overwrite: false });
  const hidden = new File(stage.documents, '.unknown');
  if (mode === 'foreign') files.set(hidden.uri, Buffer.from('unrelated'));
  const cold = await coldOpen();
  try {
    expect(cold.id).toBe(current.id);
    expect(await cold.storage.repository.getAppStyle()).toBe('stowaway');
    expect(stage.database.exists).toBe(true);
  } finally { await cold.db.closeAsync(); }
  expect(await run()).toBe('restored');
  expect(stage.folder.exists).toBe(mode === 'foreign');
  if (mode === 'foreign') {
    expect(files.get(hidden.uri)?.toString()).toBe('unrelated');
    expect(stage.database.exists).toBe(true);
  }
}, 30000);

test('a failed delete is retried after confirmation without mutating the old Library', async () => {
  const active = await openNativeLibrary();
  const remove = File.prototype.delete;
  const cancel = new AbortController();
  const spy = jest.spyOn(File.prototype, 'delete').mockImplementation(function (this: File) {
    if (this.uri.startsWith(root + '/')) throw Error('temporary failure');
    remove.call(this);
  });
  try {
    expect(await run({ signal: cancel.signal, progress(p) { if (p === 'reopening') cancel.abort(); } })).toBe('cleanup');
  } finally { spy.mockRestore(); }
  const pending = candidate;
  expect(await openNativeLibrary()).toBe(active);
  expect(directories.has(pending)).toBe(true);
  expect(await run()).toBe('restored');
  expect(directories.has(pending)).toBe(false);
}, 30000);

test.each(['normal', 'after', 'ambiguous'] as const)(
  '%s commit rebinds the entire Library and reopens it offline, keeping the prior generation intact', async mode => {
    const revision = storageRevision(), previous = await openNativeLibrary(), importer = await nativeEpubImporter();
    const before = previous.id === legacy ? original : previous.root!.slice(0, -'/documents'.length) + '/' + generationName;
    const phases: RestorePhase[] = [];
    const result = await run({ progress(phase) {
      phases.push(phase);
      if (phase === 'switching' && mode !== 'normal') fault = mode;
    } });
    expect(result).toBe(mode === 'ambiguous' ? 'uncertain' : 'restored');
    expect(phases.slice(-3)).toEqual(['staging', 'reopening', 'switching']);
    expect(storageRevision()).toBe(revision + 1);
    const current = await openNativeLibrary();
    const repo = current.storage.repository;
    expect(current.id).not.toBe(previous.id);
    expect(libraryRoot(repo)).toBe(candidate + '/documents');
    expect(() => libraryRoot(previous.storage.repository)).toThrow();
    await expect(previous.storage.repository.saveAppStyle('classic')).rejects.toThrow();
    expect(await nativeEpubImporter()).not.toBe(importer);
    expect((await importer.selectAndImport()).status).toBe('failed');
    expect(File.pickFileAsync).toHaveBeenCalledTimes(1);
    expect(await repo.getPreferences()).toMatchObject({ fontSize: 22, theme: 'paper' });
    expect(await repo.getAppStyle()).toBe('classic');
    expect(await repo.getContinueReading()).toMatchObject({ chapterId: chapter });
    expect(await repo.getStory(story.id)).toMatchObject({ unread: 0, downloaded: 0 });
    expect((await exportCopy()).equals(backup)).toBe(true);
    const cold = await coldOpen();
    try {
      expect(cold.id).toBe(current.id);
      expect(await cold.storage.repository.getAppStyle()).toBe('classic');
      expect(await cold.storage.repository.getLocator(chapter)).toEqual(await repo.getLocator(chapter));
    } finally { await cold.db.closeAsync(); }
    const old = hostSqlite(disk.get(before)!);
    try { expect(await createRepository(old.db).getAppStyle()).toBe('stowaway'); }
    finally { old.close(); }
    expect(files.get(selectionFile.uri)?.equals(backup)).toBe(true);
  }, 30000);

test('startup refuses a missing selected database or ownership marker without creating a new database', async () => {
  const active = await openNativeLibrary();
  if (active.id === legacy) expect(await run()).toBe('restored');
  const space = location((await openNativeLibrary()).id);
  for (const file of [space.database, space.marker]) {
    const originalBytes = files.get(file.uri)!;
    files.delete(file.uri);
    try {
      await expect(coldOpen()).rejects.toThrow();
      expect(files.has(file.uri)).toBe(false);
    } finally { files.set(file.uri, originalBytes); }
  }
}, 30000);

test('live preflight refuses a spoofed sample', async () => {
  const path = join(tmpdir(), 'stowaway-preflight-' + randomUUID() + '.db');
  const host = hostSqlite(path);
  try {
    await host.db.execAsync("CREATE TABLE stories(id TEXT,source TEXT,title TEXT,author TEXT); INSERT INTO stories VALUES('bad','fixture','bad','hidden')");
    await expect(checkLiveRows(host.db)).rejects.toThrow('sample');
  } finally { host.close(); unlinkSync(path); }
});

test('live preflight bounds category metadata and requires a contiguous current manifest', async () => {
  const path = join(tmpdir(), 'stowaway-preflight-' + randomUUID() + '.db'), host = hostSqlite(path);
  try {
    await migrate(host.db);
    await createRepository(host.db).seed(await bundledFixture(), { relativePath: '', byteLength: 0 });
    await host.db.execAsync(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<129)
      INSERT INTO stories (id,source,thread_id,title,author,primary_category_id)
        SELECT 'spacebattles:thread:'||n,'spacebattles',n,'test','',printf('%065536d',1) FROM ids;
      INSERT INTO threadmark_entries(story_id,post_id,chapter_id,title,position,source_url)
        SELECT id,'101',id||':post:101','sample',0,'' FROM stories WHERE source='spacebattles'`);
    await expect(checkLiveRows(host.db)).rejects.toThrow('story labels');
    await host.db.execAsync("UPDATE stories SET primary_category_id='9' WHERE source='spacebattles'");
    await checkLiveRows(host.db);
    await host.db.execAsync("UPDATE threadmark_entries SET position=3 WHERE post_id='101'");
    await expect(checkLiveRows(host.db)).rejects.toThrow('manifest');
  } finally { host.close(); unlinkSync(path); }
}, 15000);

test('a queued write drains before suspension, later writes resume only on rollback', async () => {
  const path = join(tmpdir(), 'stowaway-suspend-' + randomUUID() + '.db'), host = hostSqlite(path);
  try {
    const events: string[] = [], write = serializeWrites(host.db);
    const pending = write(async () => { events.push('drained'); });
    const pause = suspendWrites(host.db);
    const blocked = write(async () => { events.push('stale'); });
    await pending;
    const resume = await pause;
    await expect(blocked).rejects.toThrow('Library is changing');
    resume();
    await write(async () => { events.push('resumed'); });
    expect(events).toEqual(['drained', 'resumed']);
  } finally { host.close(); unlinkSync(path); }
});
