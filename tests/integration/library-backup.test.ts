import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync,
  rmdirSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createBackupExport, type ExportPhase } from '../../src/backup/export';
import { acquireStory, beginLibraryWork, isStoryBusy, withLocalStoryWrite } from '../../src/importing/ownership';
import { tmpdir } from 'node:os';
import { exportLibraryBackup, stageLibraryBackup } from '../../src/backup/library';
import { previewCounts } from '../../src/backup/preview';
import { bounds, type BackupSource } from '../../src/backup/stream';
import { checkStoredContent, prepareContent, sanitize, SANITIZER_VERSION } from '../../src/content/sanitize';
import { epubBookId, epubChapterId } from '../../src/domain/epub';
import { epubEntries, makeZip, xhtml } from '../../src/epub-spike/fixtures';
import { createSourceImageFiles } from '../../src/images/files';
import { createEpubImporter } from '../../src/importing/epub-import';
import { ownedDirectory, type EpubFiles } from '../../src/importing/epub-files';
import { originalPath } from '../../src/storage/epub-validation';
import { relativeFile } from '../../src/storage/file-primitives';
import { migrate } from '../../src/storage/migrations';
import { compileFixture, createRepository } from '../../src/storage/repository';
import { harborLog, lowWater } from '../fixtures/epub-iphone';
import { png } from '../fixtures/images';
import { hostFiles } from './host-files';
import { hostSqlite } from './host-sqlite';

const hash = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const digest = async (data: string | Uint8Array) => hash(data);
const book = lowWater(), id = epubBookId(hash(book)), section = epubChapterId(id, 1);
const story = { id: 'spacebattles:thread:9001', source: 'spacebattles' as const, threadId: '9001', title: 'A synthetic log',
  author: 'Generated', sourceUrl: 'https://forums.spacebattles.com/threads/9001/', categoryId: '9' };
const manifest = (...ids: string[]) => ({ state: 'COMPLETE' as const, entries: ids.map((postId) =>
  ({ postId, title: 'Entry ' + postId, url: 'https://forums.spacebattles.com/posts/' + postId + '/' })) });
let root: string, live: ReturnType<typeof library>, handles: number;
const closeAll = new Set<() => void>();

function library(name: string) {
  const dir = join(root, name);
  mkdirSync(dir);
  const host = hostSqlite(join(dir, 'library.db')), local = hostFiles(join(dir, 'docs'));
  closeAll.add(host.close);
  const disk = (p: string) => join(local.root, relativeFile(p));
  function open(path: string) {
    const fd = openSync(path, 'r'); handles++;
    return {
      get size() { return fstatSync(fd).size; },
      async read(at: number, n: number) {
        if (n > bounds.chunk) throw Error('oversized read');
        const data = new Uint8Array(n);
        return data.subarray(0, readSync(fd, data, 0, n, at));
      },
      close() { closeSync(fd); handles--; },
    };
  }
  const files: EpubFiles = {
    uuid: randomUUID, available: () => 2 ** 30, list: local.list,
    pick: async () => open(join(root, 'selection.epub')), open: async (path) => open(disk(path)),
    kind: (p) => !existsSync(disk(p)) ? 'missing' : statSync(disk(p)).isDirectory() ? 'directory' : 'file',
    createDirectory(p) { mkdirSync(dirname(disk(p)), { recursive: true }); mkdirSync(disk(p)); },
    create(p) {
      const fd = openSync(disk(p), 'wx'); handles++;
      return {
        write(data) { if (data.length > bounds.chunk || writeSync(fd, data) !== data.length) throw Error('write'); },
        close() { closeSync(fd); handles--; },
      };
    },
    removeFile(p) { unlinkSync(disk(p)); },
    removeEmptyDirectory(p) { rmdirSync(disk(p)); },
  };
  const discard = jest.fn(async () => {
    if (dirname(dir) !== root || name === 'live') throw Error('wrong namespace');
    host.close(); closeAll.delete(host.close);
    rmSync(dir, { recursive: true });
  });
  return { ...host, local, files, open, dir, discard, repo: createRepository(host.db),
    documentsEmpty: () => !existsSync(local.root) || !readdirSync(local.root).length,
    importer: createEpubImporter(host.db, files) };
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'stowaway-backup-')); handles = 0;
  live = library('live');
  await migrate(live.db);
  writeFileSync(join(root, 'selection.epub'), book);
});
afterEach(() => {
  for (const close of closeAll) close();
  closeAll.clear();
  if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith('stowaway-backup-')) throw Error('Unexpected test root.');
  rmSync(root, { recursive: true, force: true });
  expect(handles).toBe(0);
});

async function exportBytes(from = live) {
  const chunks: Buffer[] = [];
  const info = await exportLibraryBackup(from.db, from.files.open, async (bytes) => {
    if (bytes.length > bounds.chunk) throw Error('oversized write');
    chunks.push(Buffer.from(bytes));
  });
  const data = Buffer.concat(chunks);
  expect(info.byteLength).toBe(data.length);
  expect(info.checksum).toBe(hash(data.subarray(0, -32)));
  expect(data.subarray(-32).toString('hex')).toBe(info.checksum);
  return data;
}
function input(data: Uint8Array): BackupSource {
  return { size: data.length, read: async (at, n) => data.subarray(at, at + n) };
}
async function importBook() {
  expect(await live.importer.selectAndImport()).toMatchObject({ status: 'published', bookId: id });
  const c = (await live.repo.getChapter(section))!;
  await live.repo.saveLocator({ chapterId: c.id, contentHash: c.contentHash, blockId: c.blockIds[1]!,
    offset: 3.5, progression: .25, expandedSpoilers: [] });
  await live.repo.setEntryRead(id, 'spine:0', true);
  return { bookId: id, packageId: (await live.repo.getStory(id))!.packageId! };
}

test('round-trips a WAL library and only its durable files into an independent, reopenable database', async () => {
  const harbor = readFileSync('assets/harbor.png'), asset = 'assets/' + randomUUID() + '.png';
  live.local.mkdir('assets'); live.local.writeNew(asset, harbor);
  await live.repo.seed(await compileFixture(digest), { relativePath: asset, byteLength: harbor.length });
  await live.repo.commitInitialManifest(story, manifest('101', '102'));
  const cid = story.id + ':post:101';
  const content = await prepareContent('<p>Story 🏮</p><details>Note</details><img src="photo"/>', digest);
  await live.repo.commitDownloadedChapter(story.id, '101', content, undefined, [{
    slot: 0, blockId: content.blockIds[2]!, alt: 'Light', state: 'pending', reason: null,
    sourceUrl: 'https://forums.spacebattles.com/attachments/generated.png',
  }]);
  const image = await createSourceImageFiles(live.local, digest, randomUUID).stage(png());
  await live.repo.commitImageResults(story.id, cid, [{ slot: 0, file: image.file }]);
  image.release();
  await live.repo.setEntryRead(story.id, '101', true);
  await live.repo.recordUpdateAttempt(story.id, 100);
  await live.repo.reconcileManifest(story.id, story, manifest('102', '103'), 200);
  await live.repo.savePreferences({ font: 'charter', theme: 'paper', fontSize: 22 });
  await live.repo.saveAppStyle('classic');
  const { packageId } = await importBook();
  await live.db.runAsync("INSERT INTO settings VALUES ('unrelated','do-not-export')");
  await live.db.runAsync('INSERT INTO epub_attempts(id,package_sha256,package_bytes) VALUES(?,?,?)', randomUUID(), 'f'.repeat(64), 10);
  for (const dir of ['reader', 'stowaway-s2a', 'epub/unowned']) {
    live.local.mkdir(dir); live.local.write(dir + '/private', 'do-not-export');
  }
  expect(existsSync(join(live.dir, 'library.db-wal'))).toBe(true);
  const archive = await exportBytes();
  expect(archive.includes('do-not-export')).toBe(false);
  expect(archive.includes('stowaway-v1.owner')).toBe(false);
  const stage = library('stage');
  const path = join(root, 'test.stowaway');
  writeFileSync(path, archive);
  const stream = live.open(path);
  try { await stageLibraryBackup(stream, async () => stage); } finally { stream.close(); }
  expect(stage.discard).not.toHaveBeenCalled();
  expect(await exportBytes(stage)).toEqual(archive);
  expect(await previewCounts(stage.db)).toEqual({ stories: 1, editions: 1, listed: 5, available: 3,
    readCount: 1, unlisted: 1, positions: 1, images: 2, reading: 1, style: 1 });
  expect(await ownedDirectory(stage.files, packageId)).toBe(true);
  expect(stage.local.list('epub')).toEqual([packageId]);
  expect(stage.local.list('epub/' + packageId)).toHaveLength(3);
  expect(hash(await stage.local.read(originalPath(packageId)))).toBe(hash(book));
  expect(hash(await stage.local.read(image.file.relativePath))).toBe(image.file.digest);
  expect(hash(await stage.local.read(asset))).toBe(hash(harbor));
  expect(await stage.db.getAllAsync('SELECT * FROM epub_attempts')).toEqual([]);
  expect(live.local.exists('reader/private')).toBe(true);
  stage.close(); closeAll.delete(stage.close);
  const reopened = hostSqlite(join(stage.dir, 'library.db')); closeAll.add(reopened.close);
  const repo = createRepository(reopened.db);
  expect(await repo.listStories()).toEqual(await live.repo.listStories());
  expect(await repo.listSavedUnlisted(story.id)).toEqual(await live.repo.listSavedUnlisted(story.id));
  expect(await repo.listContents(story.id)).toEqual(await live.repo.listContents(story.id));
  expect(await repo.getContinueReading()).toMatchObject({ chapterId: section });
  expect(await repo.getLocator(section)).toEqual(await live.repo.getLocator(section));
  expect(await repo.getPreferences()).toEqual(await live.repo.getPreferences());
  expect(await repo.getAppStyle()).toBe('classic');
}, 30000);

test('Files export releases the Library before picking and the verified copy restores the original snapshot', async () => {
  await importBook();
  await live.repo.saveAppStyle('classic');
  await live.repo.commitInitialManifest(story, manifest('101'));
  const content = await prepareContent('<p>' + '🏮'.repeat(40000) + '</p>', digest);
  await live.repo.commitDownloadedChapter(story.id, '101', content);
  const snapshot = await exportBytes(), phases: ExportPhase[] = [];
  const name = 'test.stowaway', saved = join(root, name), temp = 'private.stowaway';
  const signal = new AbortController().signal;
  const service = createBackupExport({
    allowed: () => true, foreground: () => true, available: () => 2 ** 30, cleanup: () => true,
    library: async () => ({ db: live.db, open: live.files.open }),
    temporary: () => ({
      name, create: () => live.files.create(temp), open: () => live.open(join(live.local.root, temp)),
      async choose() {
        expect(handles).toBe(0);
        expect(isStoryBusy(story.id)).toBe(false);
        expect(service.cleanup()).toBe(false);
        expect((await service.run(signal, jest.fn())).status).toBe('busy');
        await live.repo.saveAppStyle('stowaway');
        await live.repo.setEntryRead(story.id, '101', true);
        return async () => {
          writeFileSync(saved, await live.local.read(temp), { flag: 'wx' });
          return live.open(saved);
        };
      },
      discard: () => live.files.removeFile(temp),
    }),
  });
  const result = await service.run(signal, (phase) => {
    phases.push(phase);
    if (phase === 'writing') expect(isStoryBusy(story.id)).toBe(true);
  });
  expect(phases).toEqual(['planning', 'writing', 'checking', 'choosing', 'confirming', 'copying', 'verifying']);
  expect(result).toEqual({ status: 'saved', bytes: snapshot.length, name, cleanupPending: false });
  expect(live.local.exists(temp)).toBe(false);
  expect(readFileSync(saved)).toEqual(snapshot);
  const stage = library('restored'), stream = live.open(saved);
  try { await stageLibraryBackup(stream, async () => stage); } finally { stream.close(); }
  expect(await stage.repo.getAppStyle()).toBe('classic');
  expect(await live.repo.getAppStyle()).toBe('stowaway');
  expect(await stage.repo.getStory(story.id)).toMatchObject({ unread: 1 });
  expect(await live.repo.getStory(story.id)).toMatchObject({ unread: 0 });
  expect(await stage.repo.getLocator(section)).toEqual(await live.repo.getLocator(section));
}, 30000);

test('export and existing Library operations exclude one another through settlement, including the EPUB picker', async () => {
  const db = live.db, created = jest.fn(() => { throw Error('unexpected write'); });
  const service = createBackupExport({
    allowed: () => true, foreground: () => true, cleanup: () => true,
    library: async () => ({ db, open: live.files.open }), available: () => 0, temporary: created,
  });
  const run = () => service.run(new AbortController().signal, jest.fn());
  const busy = async () => expect(await run()).toMatchObject({ status: 'busy' });
  for (const start of [() => acquireStory(story.id), beginLibraryWork]) {
    const release = start()!;
    try { await busy(); } finally { release(); }
  }
  await withLocalStoryWrite(story.id, busy);
  live.files.pick = async () => { await busy(); return null; };
  expect(await live.importer.selectAndImport()).toMatchObject({ status: 'cancelled' });
  const attempt = run();
  expect(() => acquireStory(id)).toThrow();
  expect(beginLibraryWork()).toBeNull();
  await expect(live.repo.setEntryRead(id, 'spine:1', true)).rejects.toMatchObject({ code: 'busy' });
  expect(await live.importer.selectAndImport()).toMatchObject({ status: 'busy' });
  expect(await live.importer.recover()).toEqual({ removed: 0, pending: true });
  expect(await attempt).toMatchObject({ status: 'space' });
  expect(created).not.toHaveBeenCalled();
  expect(isStoryBusy(id)).toBe(false);
});

test('the iPhone kit keeps separate progress for matching titles and all 300 watches after restore', async () => {
  await importBook();
  const repack = lowWater(true), long = harborLog();
  const other = epubBookId(hash(repack)), log = epubBookId(hash(long));
  for (const bytes of [repack, long]) {
    writeFileSync(join(root, 'selection.epub'), bytes);
    expect(await live.importer.selectAndImport()).toMatchObject({ status: 'published', bookId: epubBookId(hash(bytes)) });
  }
  unlinkSync(join(root, 'selection.epub'));
  await live.repo.setEntryRead(other, 'spine:2', true);
  await live.repo.setEntryRead(log, 'spine:299', true);
  const stage = library('kit');
  await stageLibraryBackup(input(await exportBytes()), async () => stage);
  expect(stage.local.list('epub')).toHaveLength(3);
  expect(await previewCounts(stage.db)).toMatchObject({ editions: 3, listed: 306, available: 306, readCount: 3, positions: 1 });
  for (const key of [id, other, log]) {
    expect(await stage.repo.listContents(key)).toEqual(await live.repo.listContents(key));
  }
  expect(await stage.repo.getContinueReading(id)).toMatchObject({ chapterId: section });
  expect(await stage.repo.getContinueReading(other)).toBeNull();
  expect(await stage.repo.getStory(log)).toMatchObject({ total: 300, downloaded: 300, unread: 299 });
  expect((await stage.repo.getChapter(epubChapterId(log, 299)))?.html).toContain('Watch 300');
  // Removing the repack must leave the original's locator and private illustration intact.
  const target = { bookId: other, packageId: (await stage.repo.getStory(other))!.packageId! };
  expect(await stage.importer.manage(target, 'remove-story')).toMatchObject({ status: 'removed', cleanupPending: false });
  expect(await stage.repo.getLocator(section)).toEqual(await live.repo.getLocator(section));
  const original = (await stage.repo.getStory(id))!;
  expect(stage.local.list('epub/' + original.packageId)).toHaveLength(3);
  expect(await live.repo.getStory(other)).toMatchObject({ title: 'Low Water', unread: 2 });
}, 150000);

test('a removed reading copy stays removed and restores from its staged private original with progress', async () => {
  const target = await importBook();
  expect(await live.importer.manage(target, 'remove-copy')).toMatchObject({ status: 'published' });
  const stage = library('stage');
  await stageLibraryBackup(input(await exportBytes()), async () => stage);
  expect(await stage.repo.getChapter(section)).toBeNull();
  expect(await stage.repo.getContinueReading(id)).toBeNull();
  expect(await stage.repo.getStory(id)).toMatchObject({ downloaded: 0, unread: 2 });
  expect(await previewCounts(stage.db)).toMatchObject({ editions: 1, listed: 3, available: 0, readCount: 1, images: 0, positions: 1 });
  unlinkSync(join(root, 'selection.epub'));
  // Removing the reading copy rotates the package. Pre-removal confirmations must stay stale.
  expect(await stage.importer.manage(target, 'restore-copy')).toMatchObject({ status: 'failed' });
  const current = { bookId: id, packageId: (await stage.repo.getStory(id))!.packageId! };
  expect(await stage.importer.manage(current, 'restore-copy')).toMatchObject({ status: 'published' });
  expect(await stage.repo.getLocator(section)).toEqual(await live.repo.getLocator(section));
  expect(await stage.repo.getStory(id)).toMatchObject({ downloaded: 3, unread: 2 });
  expect(await live.repo.getChapter(section)).toBeNull();
}, 20000);

// Rewrite a framed record and reseal the whole input. This simulates a malicious provider,
// not just an accidental bit flip. No source-controlled SQL is used by the restore path.
function alter(data: Buffer, table: string, change: (row: unknown[]) => void, index = 0) {
  let cursor = 0, start = 0;
  function read(): unknown[] {
    start = cursor;
    const length = data.readUInt32BE(cursor); cursor += 4 + length;
    return JSON.parse(data.subarray(start + 4, cursor).toString('utf8'));
  }
  let record = read();
  if (table !== 'header') {
    for (;;) {
      const [name, count] = read();
      if (name === table) {
        for (let i = 0; i <= index; i++) record = read();
        break;
      }
      if (name === 'files') throw Error('Table missing');
      for (let i = 0; i < Number(count); i++) read();
    }
  }
  change(record);
  const json = Buffer.from(JSON.stringify(record)), length = Buffer.alloc(4);
  length.writeUInt32BE(json.length);
  return seal(Buffer.concat([data.subarray(0, start), length, json, data.subarray(cursor, -32)]));
}
function seal(data: Buffer) { return Buffer.concat([data, createHash('sha256').update(data).digest()]); }

test('checksum, version, size and truncated inputs are rejected before allocating a staging area', async () => {
  const data = await exportBytes(), alloc = jest.fn(async () => live);
  const corrupt = Buffer.from(data); corrupt[7] = corrupt[7]! ^ 1;
  for (const bytes of [data.subarray(0, -1), corrupt, alter(data, 'header', (r) => { r[1] = 2; }),
    alter(data, 'header', (r) => { r[2] = 6; }), seal(Buffer.from([255, 255, 255, 255]))]) {
    await expect(stageLibraryBackup(input(bytes), alloc)).rejects.toMatchObject({ code: 'invalid' });
  }
  await expect(stageLibraryBackup({ ...input(data), size: bounds.bytes + 1 }, alloc)).rejects.toMatchObject({ code: 'invalid' });
  await expect(stageLibraryBackup({ ...input(data), read: async () => new Uint8Array(0) }, alloc)).rejects.toMatchObject({ code: 'invalid' });
  expect(alloc).not.toHaveBeenCalled();
});

test('a valid checksum never grants access to an occupied database or file namespace', async () => {
  await live.repo.saveAppStyle('classic');
  const source = input(await exportBytes());
  await expect(stageLibraryBackup(source, async () => live)).rejects.toMatchObject({ code: 'occupied' });
  expect(live.discard).not.toHaveBeenCalled();
  expect(await live.repo.getAppStyle()).toBe('classic');
  const occupied = library('occupied');
  occupied.local.mkdir('foreign'); occupied.local.write('foreign/file', 'keep');
  await expect(stageLibraryBackup(source, async () => occupied)).rejects.toMatchObject({ code: 'occupied' });
  expect(occupied.discard).not.toHaveBeenCalled();
  expect(hash(await occupied.local.read('foreign/file'))).toBe(hash('keep'));
});

test('rejects resealed hostile rows, unsafe paths, conflicting editions and extra or damaged payloads', async () => {
  await importBook();
  await live.repo.saveAppStyle('classic');
  const data = await exportBytes(), patched = Buffer.from(data.subarray(0, -32));
  patched[patched.length - 1] = patched[patched.length - 1]! ^ 1;
  const cases = [
    alter(data, 'stories', (r) => { r[1] = 'remote'; }),
    alter(data, 'settings', (r) => { r[0] = 'build-audience'; }),
    alter(data, 'threadmark_entries', (r) => { r[2] = 'wrong'; }),
    alter(data, 'reading_positions', (r) => { r[2] = 'block-9999'; }),
    alter(data, 'local_imports', (r) => { r[2] = '../live/library.db'; }),
    alter(data, 'local_imports', (r) => { r[5] = 'future'; }),
    alter(data, 'local_import_entries', (r) => { r[4] = '0'.repeat(64); }),
    alter(data, 'chapter_images', (r) => { r[7] = 'epub/' + randomUUID() + '/x.png'; }),
    alter(data, 'chapter_images', (r) => { r[2] = 'block-0001'; }),
    alter(data, 'chapter_images', (r) => { r[4] = 'x'.repeat(201); }),
    // Remove only the middle section, which has no image rows. Its neighbours remain readable.
    alter(data, 'chapters', (r) => { r.splice(5, 7, '', '', '', '[]', '{}', 'unknown', 0); }, 1),
    alter(data, 'chapters', (r) => { r[5] += '<script>bad()</script>'; r[6] = hash(SANITIZER_VERSION + '\n' + r[5]); }),
    alter(data, 'chapters', (r) => { r[5] = String(r[5]).replace('Gull Street', 'Altered'); r[6] = hash(SANITIZER_VERSION + '\n' + r[5]); }),
    seal(Buffer.concat([data.subarray(0, -32), Buffer.from('extra')])), seal(patched),
  ];
  for (const bad of cases) {
    const stage = library('scratch');
    await expect(stageLibraryBackup(input(bad), async () => stage)).rejects.toMatchObject({ code: 'invalid' });
    expect(stage.discard).toHaveBeenCalledTimes(1);
    expect(existsSync(stage.dir)).toBe(false);
  }
  expect(await exportBytes()).toEqual(data);
}, 30000);

test('the stored-content check accepts generated markup and rejects active content even outside an EPUB', () => {
  const clean = sanitize('<p>Tea &amp; coffee<img src="a"/></p><details>Read me</details>' +
    '<a href="https://example.org/?x=1&amp;y=2">A &amp; B</a><img src="fixture://harbor.png" alt="Image"/>');
  expect(checkStoredContent(clean.html)).toEqual(clean);
  for (const html of ['<script>bad()</script>', '<div onclick="bad()"></div>', '<iframe />',
    clean.html.replace('https://example.org/', 'javascript:bad'), clean.html.replace('asset-harbor.png', 'https://example.org/'),
    clean.html.replace('data-block="true"', 'data-block="true" onclick="bad()"')]) {
    expect(() => checkStoredContent(html)).toThrow();
  }
});

test('rejects failure, cancellation and a changed provider between passes without affecting the source', async () => {
  await importBook();
  const data = await exportBytes();
  for (const mode of ['commit', 'cancel', 'short-write', 'changed-input', 'disk-full']) {
    const stage = library('scratch'), controller = new AbortController();
    const create = stage.files.create;
    stage.files.create = (name) => {
      const file = create(name);
      if (mode === 'commit') stage.failNextCommit();
      if (mode === 'cancel') controller.abort();
      if (name.endsWith('original.epub') && mode === 'short-write') return { ...file, write() {} };
      if (mode === 'disk-full') return { ...file, write() { throw Error('private file name'); } };
      return file;
    };
    const provider = input(data);
    await expect(stageLibraryBackup(provider, async () => {
      if (mode === 'changed-input') provider.read = input(alter(data, 'stories', (r) => { r[3] = 'Low water'; })).read;
      return stage;
    }, controller.signal)).rejects.toMatchObject({ code: mode === 'cancel' ? 'cancelled' : 'invalid' });
    expect(stage.discard).toHaveBeenCalledTimes(1);
    expect(existsSync(stage.dir)).toBe(false);
  }
  expect(await exportBytes()).toEqual(data);
}, 30000);

test('the serialized snapshot sees prior settings and excludes a later write until its file reads settle', async () => {
  await importBook();
  const prior = live.repo.saveAppStyle('classic');
  let later: Promise<void> | undefined;
  const chunks: Buffer[] = [];
  await exportLibraryBackup(live.db, async (path) => {
    later ??= live.repo.saveAppStyle('stowaway');
    expect(await live.repo.getAppStyle()).toBe('classic');
    return live.files.open(path);
  }, async (chunk) => { chunks.push(Buffer.from(chunk)); });
  await Promise.all([prior, later]);
  expect(await live.repo.getAppStyle()).toBe('stowaway');
  const stage = library('staged');
  await stageLibraryBackup(input(Buffer.concat(chunks)), async () => stage);
  expect(await stage.repo.getAppStyle()).toBe('classic');
}, 15000);

test('a failed commit, cancellation, missing original or sink failure cannot complete an export or jam the writer', async () => {
  const { packageId } = await importBook();
  const complete = await exportBytes();
  live.failNextCommit();
  const partial: Buffer[] = [];
  await expect(exportLibraryBackup(live.db, live.files.open, async (b) => {
    partial.push(Buffer.from(b));
  })).rejects.toMatchObject({ code: 'export' });
  expect(Buffer.concat(partial)).toEqual(complete.subarray(0, -32));
  const controller = new AbortController();
  await expect(exportLibraryBackup(live.db, live.files.open, async () => controller.abort(), controller.signal))
    .rejects.toMatchObject({ code: 'cancelled' });
  await expect(exportLibraryBackup(live.db, live.files.open, async () => { throw Error('private'); }))
    .rejects.toMatchObject({ code: 'export', message: 'Library backup export' });
  live.files.removeFile(originalPath(packageId));
  await expect(exportBytes()).rejects.toMatchObject({ code: 'export' });
  await live.repo.saveAppStyle('classic');
  expect(await live.repo.getAppStyle()).toBe('classic');
  expect(await live.repo.getChapter(section)).not.toBeNull();
}, 20000);

test('multi-chunk originals and text preserve legacy chapter IDs and older locators', async () => {
  const padded = makeZip([...epubEntries(), { name: 'Book/padding', bytes: new Uint8Array(180000) }]);
  writeFileSync(join(root, 'selection.epub'), padded);
  const selected = await live.importer.selectAndImport();
  expect(selected).toMatchObject({ status: 'published', bookId: epubBookId(hash(padded)) });
  await live.repo.commitInitialManifest(story, manifest('101'));
  const content = await prepareContent('<p>' + '🏮'.repeat(40000) + '</p>', digest);
  await live.repo.commitDownloadedChapter(story.id, '101', content);
  await live.db.runAsync('UPDATE chapters SET id=? WHERE story_id=?', 'legacy', story.id);
  await live.db.runAsync('UPDATE threadmark_entries SET chapter_id=? WHERE story_id=?', 'legacy', story.id);
  await live.repo.saveLocator({ chapterId: 'legacy', contentHash: content.contentHash, blockId: 'block-0001',
    expandedSpoilers: [], offset: 4, progression: .5 });
  await live.db.runAsync("UPDATE reading_positions SET block_id='block-0050', content_hash=? WHERE chapter_id='legacy'", hash('old'));
  const stage = library('restored');
  const provider = input(await exportBytes());
  const sizes: number[] = [];
  await stageLibraryBackup({ size: provider.size, async read(at, n) {
    sizes.push(n);
    return provider.read(at, n);
  } }, async () => stage);
  expect(Math.max(...sizes)).toBe(65536);
  expect(await stage.repo.getLocator('legacy')).toEqual(await live.repo.getLocator('legacy'));
  expect((await stage.repo.getChapter('legacy'))?.html).toBe(content.html);
  const saved = (await stage.repo.getStory(epubBookId(hash(padded))))!;
  expect(hash(await stage.local.read(originalPath(saved.packageId!)))).toBe(hash(padded));
}, 30000);

test('rejects isolated S2A schema, protects unrelated files and never marks a failed discard successful', async () => {
  const s2a = library('isolated');
  await migrate(s2a.db, 1);
  await expect(exportBytes(s2a)).rejects.toMatchObject({ code: 'export' });
  expect(await s2a.db.getFirstAsync('PRAGMA user_version')).toEqual({ user_version: 1 });
  const data = await exportBytes();
  const stage = library('scratch');
  stage.discard.mockImplementationOnce(async () => { throw Error('private cleanup detail'); });
  const extra = seal(Buffer.concat([data.subarray(0, -32), Buffer.from('extra')]));
  await expect(stageLibraryBackup(input(extra), async () => stage)).rejects.toMatchObject({
    code: 'cleanup', message: 'Library backup cleanup',
  });
  expect(await stage.db.getAllAsync('SELECT * FROM stories')).toEqual([]);
  expect(await exportBytes()).toEqual(data);
});

test('one EPUB section can preserve over 3,000 omitted placements without accepting oversized metadata', async () => {
  const entries = epubEntries();
  entries.find((e) => e.name.endsWith('main.xhtml'))!.text = xhtml('<img src="missing.png"/>'.repeat(3001));
  const packageBytes = makeZip(entries);
  writeFileSync(join(root, 'selection.epub'), packageBytes);
  expect(await live.importer.selectAndImport()).toMatchObject({ status: 'published' });
  const data = await exportBytes(), stage = library('scratch');
  await stageLibraryBackup(input(data), async () => stage);
  const chapter = epubChapterId(epubBookId(hash(packageBytes)), 1);
  const rows = await stage.repo.listChapterImages(chapter);
  expect(rows).toHaveLength(3001);
  expect(rows.every((r) => r.state === 'omitted')).toBe(true);
  for (const [field, size] of [[3, 2049], [6, 129]] as const) {
    const bad = alter(data, 'chapter_images', (r) => { r[field] = 'x'.repeat(size); });
    const rejected = library('rejected');
    await expect(stageLibraryBackup(input(bad), async () => rejected)).rejects.toMatchObject({ code: 'invalid' });
    expect(rejected.discard).toHaveBeenCalledTimes(1);
  }
}, 60000);
