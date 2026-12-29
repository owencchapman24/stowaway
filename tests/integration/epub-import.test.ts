import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
  readSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { editionLabel, epubBookId, epubChapterId } from '../../src/domain/epub';
import { harborLog, lowWater } from '../fixtures/epub-iphone';
import { createRepository } from '../../src/storage/repository';
import { createLocalContentFiles } from '../../src/storage/local-files';
import { cleanupStoryRenders, protectRender } from '../../src/storage/render-cleanup';
import { hostFiles } from './host-files';
import { isStoryBusy } from '../../src/importing/ownership';
import { epubEntries, makeZip, tinyPng, xhtml } from '../../src/epub-spike/fixtures';
import { replaceEntry } from '../../src/epub-spike/corpus';
import { LIMITS } from '../../src/epub-spike/limits';
import { createEpubImporter } from '../../src/importing/epub-import';
import { markOwned, type EpubFiles } from '../../src/importing/epub-files';
import { relativeFile } from '../../src/storage/file-primitives';
import { attemptDirectory, originalPath } from '../../src/storage/epub-validation';
import { createEpubStorage } from '../../src/storage/epub';
import { migrate } from '../../src/storage/migrations';
import { hostSqlite } from './host-sqlite';
import { png } from '../fixtures/images';

const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const book = makeZip(epubEntries()), bookId = epubBookId(hash(book));
let root: string, host: ReturnType<typeof hostSqlite>, files: EpubFiles, importer: ReturnType<typeof createEpubImporter>;
let handles: number, chunks: number[], writes: string[];
const disk = (path: string) => join(root, relativeFile(path));
function input(path: string) {
  const fd = openSync(disk(path), 'r'); handles++;
  return {
    get size() { return fstatSync(fd).size; },
    async read(at: number, n: number) {
      chunks.push(n);
      const bytes = new Uint8Array(n);
      return bytes.subarray(0, readSync(fd, bytes, 0, n, at));
    },
    close() { closeSync(fd); handles--; },
  };
}
const storage = () => createEpubStorage(host.db, files.open);
function reopen() {
  host.close(); host = hostSqlite(disk('library.db'));
  importer = createEpubImporter(host.db, files);
}
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'stowaway-retain-')); handles = 0; chunks = []; writes = [];
  host = hostSqlite(disk('library.db')); await migrate(host.db);
  writeFileSync(disk('picked.epub'), book);
  files = {
    uuid: randomUUID, available: () => 2 ** 30,
    pick: async () => input('picked.epub'), open: async (path) => input(path),
    kind: (path) => !existsSync(disk(path)) ? 'missing' : statSync(disk(path)).isDirectory() ? 'directory' : 'file',
    createDirectory(path) { mkdirSync(disk('epub'), { recursive: true }); mkdirSync(disk(path)); },
    create(path) {
      const fd = openSync(disk(path), 'wx'); handles++; writes.push(path);
      return {
        write(bytes) { chunks.push(bytes.length); if (writeSync(fd, bytes) !== bytes.length) throw Error('Short write'); },
        close() { closeSync(fd); handles--; },
      };
    },
    list: (path) => readdirSync(disk(path)),
    removeFile(path) { unlinkSync(disk(path)); },
    removeEmptyDirectory(path) { rmdirSync(disk(path)); },
  };
  importer = createEpubImporter(host.db, files);
});
afterEach(() => {
  host.close();
  if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith('stowaway-retain-')) throw Error('Unexpected test root.');
  rmSync(root, { recursive: true, force: true });
  expect(handles).toBe(0);
  expect(chunks.every((n) => n <= LIMITS.buffer)).toBe(true);
});

const folders = () => files.kind('epub') === 'directory' ? files.list('epub') : [];
async function clean() {
  for (const table of ['epub_attempts', 'epub_staged_chapters', 'stories', 'chapters', 'threadmark_entries', 'local_imports', 'local_import_entries', 'chapter_images']) {
    expect(await host.db.getAllAsync(`SELECT * FROM ${table}`)).toEqual([]);
  }
  expect(folders()).toEqual([]);
  expect(files.kind('picked.epub')).toBe('file');
}
function atWrite(prefix: string, action: () => void) {
  const transaction = host.db.withExclusiveTransactionAsync;
  host.db.withExclusiveTransactionAsync = (work) => transaction((tx) => work({ ...tx, async runAsync(sql, ...params) {
    const result = await tx.runAsync(sql, ...params);
    if (sql.startsWith(prefix)) action();
    return result;
  } }));
}

test.each([2, 3] as const)('retains the exact EPUB%d bytes, raw resource hashes and one shared image across restart', async (version) => {
  const entries = [...epubEntries(version), { name: 'Book/padding', bytes: new Uint8Array(150000) }];
  const bytes = makeZip(entries);
  writeFileSync(disk('picked.epub'), bytes);
  const result = await importer.selectAndImport();
  const id = epubBookId(hash(bytes));
  expect(result).toEqual({ status: 'published', bookId: id, cleanupPending: false });
  expect(chunks).toContain(LIMITS.buffer);
  expect(writes.filter((path) => path.endsWith('.png'))).toHaveLength(1);
  unlinkSync(disk('picked.epub'));
  reopen();
  const saved = (await storage().getPublishedBook(id))!;
  expect(saved).toMatchObject({ packageHash: hash(bytes), opfPath: 'Book/package.opf', byteLength: bytes.length });
  expect(hash(readFileSync(disk(saved.relativePath)))).toBe(hash(bytes));
  const resources = await host.db.getAllAsync<{ resource_path: string; resource_sha256: string; opf_item_id: string; role: string }>(
    'SELECT resource_path, resource_sha256, opf_item_id, role FROM local_import_entries ORDER BY post_id');
  expect(resources.map((r) => r.opf_item_id)).toEqual(['front', 'main', 'end']);
  expect(resources[2]!.role).toBe('auxiliary');
  for (const r of resources) expect(r.resource_sha256).toBe(hash(entries.find((e) => e.name === r.resource_path)!.text!));
  const rows = await host.db.getAllAsync<{ relative_path: string }>('SELECT relative_path FROM chapter_images');
  expect(rows).toHaveLength(2);
  expect(rows[0]).toEqual(rows[1]);
  expect(hash(readFileSync(disk(rows[0]!.relative_path)))).toBe(hash(tinyPng()));
  expect(await storage().privateAttempts()).toEqual([]);
  expect(await importer.recover()).toEqual({ removed: 0, pending: false });
  expect(folders()).toEqual([saved.packageId]);
});

test('pixel-budget omissions do not orphan unused files or lose a later accepted reference', async () => {
  for (const usedLater of [false, true]) {
    const entries = epubEntries();
    const opf = entries.find((e) => e.name.endsWith('.opf'))!;
    opf.text = opf.text!.replace('</manifest>', '<item id="other" href="Images/other.png" media-type="image/png"/></manifest>');
    entries.push({ name: 'Book/Images/other.png', bytes: tinyPng() });
    entries.find((e) => e.name.endsWith('pixel.png'))!.bytes = png(2048, 2048);
    entries.find((e) => e.name.endsWith('main.xhtml'))!.text = xhtml('<img src="../Images/pixel.png"/>'.repeat(2) + '<img src="../Images/other.png"/>');
    if (usedLater) entries.find((e) => e.name.endsWith('end.xhtml'))!.text = xhtml('<img src="../Images/other.png"/>');
    const bytes = makeZip(entries);
    writeFileSync(disk('picked.epub'), bytes);
    expect((await importer.selectAndImport()).status).toBe('published');
    const record = (await storage().getPublishedBook(epubBookId(hash(bytes))))!;
    expect(files.list(attemptDirectory(record.packageId)).filter((n) => n.endsWith('.png'))).toHaveLength(usedLater ? 2 : 1);
  }
  expect(await host.db.getAllAsync("SELECT reason FROM chapter_images WHERE state='omitted'")).toEqual(
    [{ reason: 'chapter-pixel-budget' }, { reason: 'chapter-pixel-budget' }]);
});

test.each(['provider', 'cancel', 'zero', 'oversize', 'short', 'changed', 'read', 'write', 'close', 'low', 'unknown', 'after-pick', 'during-stage'] as const)(
  'unusable input or space at %s never publishes or leaks provider information', async (mode) => {
    const secret = 'file:///private/name.epub';
    if (mode === 'low' || mode === 'unknown') files.available = () => mode === 'low' ? LIMITS.reserve - 1 : NaN;
    let picks = 0;
    files.pick = async () => {
      picks++;
      if (mode === 'provider') throw Error(secret);
      if (mode === 'cancel') return null;
      if (mode === 'after-pick') files.available = () => LIMITS.reserve;
      const source = input('picked.epub');
      let read = false;
      return {
        get size() { return mode === 'zero' ? 0 : mode === 'oversize' ? LIMITS.archive + 1 : source.size + (read && mode === 'changed' ? 1 : 0); },
        async read(at, n) {
          if (mode === 'read') throw Error(secret);
          read = true;
          if (mode === 'during-stage') files.available = () => 1;
          return source.read(at, mode === 'short' ? n - 1 : n);
        },
        close() { source.close(); if (mode === 'close') throw Error(secret); },
      };
    };
    if (mode === 'write') {
      const create = files.create;
      files.create = (path) => {
        const writer = create(path);
        return path.endsWith('.epub') ? { ...writer, write() { throw Error(secret); } } : writer;
      };
    }
    const outcome = await importer.selectAndImport();
    expect(picks).toBe(['low', 'unknown'].includes(mode) ? 0 : 1);
    expect(outcome.status).toBe(mode === 'cancel' ? 'cancelled' : 'failed');
    if (['zero', 'oversize', 'after-pick'].includes(mode)) expect(writes).toEqual([]);
    if (['provider', 'short', 'changed', 'read', 'write', 'close'].includes(mode)) expect(outcome).toMatchObject({ reason: 'io' });
    if (['low', 'unknown', 'after-pick', 'during-stage'].includes(mode)) expect(outcome).toMatchObject({ reason: 'space' });
    expect(JSON.stringify(outcome)).not.toContain(secret);
    await clean();
  });

test.each(['copy', 'hash', 'stage', 'validation', 'publish', 'final guard'] as const)('cancellation at %s leaves the previous database intact', async (phase) => {
  const controller = new AbortController(), stop = () => controller.abort();
  if (phase === 'copy') {
    files.pick = async () => { const source = input('picked.epub');
      return { ...source, async read(at, n) { stop(); return source.read(at, n); } }; };
  } else if (phase === 'hash') {
    files.open = async (path) => { const file = input(path);
      return { ...file, async read(at, n) { stop(); return file.read(at, n); } }; };
  } else {
    const statements = { stage: 'INSERT INTO epub_staged_chapters', validation: 'UPDATE epub_attempts',
      publish: 'INSERT INTO chapters', 'final guard': 'DELETE FROM epub_attempts' };
    atWrite(statements[phase], stop);
  }
  expect(await importer.selectAndImport(controller.signal)).toEqual({ status: 'cancelled', cleanupPending: false });
  await clean();
});

test.each(['bad last chapter', 'CRC', 'changed copy', 'changed image', 'failed chapter transaction', 'failed publish'] as const)(
  '%s rolls back all file and database work', async (mode) => {
    let staged = 0;
    atWrite('INSERT INTO epub_staged_chapters', () => {
      staged++;
      if (mode === 'failed chapter transaction') host.failNextCommit();
    });
    if (mode === 'bad last chapter') writeFileSync(disk('picked.epub'), makeZip(replaceEntry(epubEntries(), 'Book/Text/end.xhtml', '<invalid>')));
    if (mode === 'CRC') {
      const bytes = book.slice(), index = Buffer.from(bytes).indexOf(Buffer.from(tinyPng()));
      expect(index).toBeGreaterThan(0);
      bytes[index + 18] = bytes[index + 18]! ^ 1; writeFileSync(disk('picked.epub'), bytes);
    }
    if (mode === 'failed publish') atWrite('INSERT INTO local_imports', () => host.failNextCommit());
    if (mode === 'changed copy' || mode === 'changed image') {
      const create = files.create;
      files.create = (path) => {
        const writer = create(path);
        if (!path.endsWith(mode === 'changed copy' ? '.epub' : '.png')) return writer;
        return { ...writer, close() {
          writer.close(); const bytes = readFileSync(disk(path)); bytes[0] = 0; writeFileSync(disk(path), bytes);
        } };
      };
    }
    expect(await importer.selectAndImport()).toMatchObject({ status: 'failed', cleanupPending: false });
    if (mode === 'bad last chapter') expect(staged).toBe(2);
    if (mode === 'CRC') expect(staged).toBe(1);
    await clean();
  });

test('a second request cannot open a picker on the same service while a selection is pending', async () => {
  let cancel!: () => void;
  files.pick = () => new Promise((resolve) => { cancel = () => resolve(null); });
  const first = importer.selectAndImport();
  expect((await importer.selectAndImport()).status).toBe('busy');
  cancel();
  expect((await first).status).toBe('cancelled');
});

test('an aborted picker result releases the provider handle without allocating a directory', async () => {
  const controller = new AbortController();
  files.pick = async () => { controller.abort(); return input('picked.epub'); };
  expect(await importer.selectAndImport(controller.signal)).toEqual({ status: 'cancelled', cleanupPending: false });
  expect(writes).toEqual([]);
  await clean();
});

test('an image write failure aborts the import instead of turning into an omitted image', async () => {
  const create = files.create;
  files.create = (path) => {
    const writer = create(path);
    return path.endsWith('.png') ? { ...writer, write() { throw Error('write failed'); } } : writer;
  };
  expect(await importer.selectAndImport()).toEqual({ status: 'failed', reason: 'io', cleanupPending: false });
  await clean();
});

test('a foreign file in place of the private root blocks recovery without deletion', async () => {
  writeFileSync(disk('epub'), 'keep');
  expect(await importer.recover()).toEqual({ removed: 0, pending: true });
  expect(readFileSync(disk('epub'), 'utf8')).toBe('keep');
});

test('two publishers race without replacing a winner, and a losing cleanup failure is retryable', async () => {
  const second = createEpubImporter(host.db, files);
  const [a, b] = await Promise.all([importer.selectAndImport(), second.selectAndImport()]);
  expect([a.status, b.status].sort()).toEqual(['duplicate', 'published']);
  const saved = (await storage().getPublishedBook(bookId))!;
  expect(folders()).toEqual([saved.packageId]);
  const remove = files.removeFile;
  files.removeFile = () => { throw Error('locked'); };
  expect(await importer.selectAndImport()).toEqual({ status: 'duplicate', bookId, cleanupPending: true });
  expect(folders()).toHaveLength(2);
  files.removeFile = remove; reopen();
  expect(await importer.recover()).toEqual({ removed: 1, pending: false });
  expect(folders()).toEqual([saved.packageId]);
  expect(await storage().getPublishedBook(bookId)).toEqual(saved);
});

test.each(['published', 'duplicate', 'uncertain'] as const)('driver rejects after COMMIT with %s readback', async (mode) => {
  if (mode === 'duplicate') await importer.selectAndImport();
  let commit = false, injected = false;
  atWrite('DELETE FROM epub_attempts', () => { commit = !injected; });
  const transaction = host.db.withExclusiveTransactionAsync;
  host.db.withExclusiveTransactionAsync = async (work) => {
    await transaction(work);
    if (commit) {
      commit = false; injected = true;
      if (mode === 'uncertain') host.db.getFirstAsync = async () => { throw Error('unknown'); };
      throw Error('driver close');
    }
  };
  const result = await importer.selectAndImport();
  expect(result).toMatchObject({ status: mode, cleanupPending: mode === 'uncertain' });
  reopen();
  const saved = (await storage().getPublishedBook(bookId))!;
  expect(folders()).toEqual([saved.packageId]);
  expect(hash(readFileSync(disk(saved.relativePath)))).toBe(hash(book));
  expect(await importer.recover()).toEqual({ removed: 0, pending: false });
});

test.each(['database', 'directory'])('failure during %s cleanup can be retried after restart', async (mode) => {
  const remove = files.removeEmptyDirectory;
  if (mode === 'directory') files.removeEmptyDirectory = () => { throw Error('locked'); };
  if (mode === 'database') {
    let cleanup = false;
    atWrite('DELETE FROM epub_attempts', () => { cleanup = true; });
    const transaction = host.db.withExclusiveTransactionAsync;
    host.db.withExclusiveTransactionAsync = async (work) => {
      await transaction(work);
      if (cleanup) throw Error('cleanup close failed after commit');
    };
  }
  writeFileSync(disk('picked.epub'), makeZip(replaceEntry(epubEntries(), 'Book/Text/end.xhtml', '<invalid>')));
  expect(await importer.selectAndImport()).toEqual({ status: 'failed', reason: 'invalid', cleanupPending: true });
  expect(folders()).toHaveLength(1);
  files.removeEmptyDirectory = remove; reopen();
  expect(await importer.recover()).toEqual({ removed: 1, pending: false });
  await clean();
});

test('failed publication plus failed readback preserves a sealed attempt until explicit recovery', async () => {
  atWrite('INSERT INTO local_imports', () => {
    host.failNextCommit();
    host.db.getFirstAsync = async () => { throw Error('offline'); };
  });
  expect(await importer.selectAndImport()).toEqual({ status: 'uncertain', cleanupPending: true });
  reopen();
  const [id] = folders();
  expect(await storage().inspect(id!)).toEqual({ id, state: 'validated', chapters: 3 });
  expect(files.kind(originalPath(id!))).toBe('file');
  host.failNextCommit();
  expect(await importer.recover()).toEqual({ removed: 0, pending: true });
  expect(files.kind(originalPath(id!))).toBe('file');
  reopen();
  expect(await importer.recover()).toEqual({ removed: 1, pending: false });
  await clean();
});

test('recovery preserves active copies, including the window before begin', async () => {
  let entered!: () => void, resume!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { resume = resolve; });
  files.pick = async () => { const file = input('picked.epub');
    return { ...file, async read(at, n) { entered(); await blocked; return file.read(at, n); } }; };
  const work = importer.selectAndImport();
  await started;
  expect(await createEpubImporter(host.db, files).recover()).toEqual({ removed: 0, pending: false });
  resume();
  expect((await work).status).toBe('published');
});
test('restart discards only unreferenced owned attempts and preserves unknown files, foreign folders and shared references', async () => {
  const abandoned = randomUUID(), orphan = randomUUID(), missing = randomUUID(), foreign = randomUUID(), guarded = randomUUID(), shared = randomUUID();
  for (const id of [abandoned, orphan, guarded, shared]) {
    files.createDirectory(attemptDirectory(id)); markOwned(files, id);
    writeFileSync(disk(originalPath(id)), book);
  }
  files.createDirectory(attemptDirectory(foreign)); writeFileSync(disk(originalPath(foreign)), 'external');
  writeFileSync(disk(attemptDirectory(guarded) + '/keep.txt'), 'keep');
  mkdirSync(disk('epub/other'));
  for (const id of [abandoned, missing]) await storage().begin({ id, packageHash: hash(book), byteLength: book.length });
  await host.db.runAsync('INSERT INTO assets(id,relative_path,byte_length) VALUES (?,?,?)', 'external', originalPath(shared), book.length);
  reopen();
  expect(await importer.recover()).toEqual({ removed: 3, pending: true });
  expect(await storage().privateAttempts()).toEqual([]);
  expect(folders().sort()).toEqual([foreign, guarded, shared, 'other'].sort());
  expect(readFileSync(disk(originalPath(foreign)), 'utf8')).toBe('external');
  expect(readFileSync(disk(attemptDirectory(guarded) + '/keep.txt'), 'utf8')).toBe('keep');
  expect(files.kind(originalPath(shared))).toBe('file');
  expect(files.kind(originalPath(orphan))).toBe('missing');
  expect(files.kind(originalPath(guarded))).toBe('file');
});
test('UUID collision cannot overwrite or delete a published directory even if the file vanishes', async () => {
  await importer.selectAndImport();
  const saved = (await storage().getPublishedBook(bookId))!;
  files.uuid = () => saved.packageId;
  unlinkSync(disk(saved.relativePath));
  expect((await importer.selectAndImport()).status).toBe('failed');
  expect(files.kind(attemptDirectory(saved.packageId))).toBe('directory');
  expect(await storage().getPublishedBook(bookId)).toEqual(saved);
});

// Optional local timing includes the exclusive transaction, readback, FK guard and COMMIT.
// There is deliberately no device-performance assertion on host wall time.
test.each([3, 40])('publishes a %d-chapter book in one transaction', async (count) => {
  const entries = epubEntries(), opf = entries.find((e) => e.name.endsWith('.opf'))!;
  for (let i = 3; i < count; i++) {
    opf.text = opf.text!.replace('</manifest>', `<item id="s${i}" href="Text/s${i}.xhtml" media-type="application/xhtml+xml"/></manifest>`)
      .replace('</spine>', `<itemref idref="s${i}"/></spine>`);
    entries.push({ name: `Book/Text/s${i}.xhtml`, text: xhtml(`<h1>Section ${i}</h1><img src="../Images/pixel.png"/>` +
      '<p>Original synthetic text for file import and storage timing.</p>'.repeat(120)) });
  }
  writeFileSync(disk('picked.epub'), makeZip(entries));
  let publishing = false;
  const durations: number[] = [];
  atWrite('INSERT INTO local_imports', () => { publishing = true; });
  const transaction = host.db.withExclusiveTransactionAsync;
  host.db.withExclusiveTransactionAsync = async (work) => {
    publishing = false;
    const start = performance.now();
    await transaction(work);
    if (publishing) durations.push(performance.now() - start);
  };
  expect((await importer.selectAndImport()).status).toBe('published');
  expect(durations).toHaveLength(1);
  expect(await host.db.getAllAsync('SELECT id FROM chapters')).toHaveLength(count);
  if (process.env.STOWAWAY_EPUB_TIMING === '1') {
    console.info(`Synthetic publication, ${count} chapters, ${durations[0]!.toFixed(1)} ms`);
  }
}, 60000);

const main = epubChapterId(bookId, 1);
const repository = () => createRepository(host.db);
async function target() {
  const saved = await repository().getStory(bookId);
  expect(saved?.source).toBe('epub');
  return { bookId, packageId: saved!.packageId! };
}
async function readBook() {
  const progress: string[] = [];
  expect((await importer.selectAndImport(undefined, (state) => progress.push(state.phase))).status).toBe('published');
  expect(progress).toEqual(['select', 'copy', 'validate', 'validate', 'validate', 'validate', 'save']);
  const repo = repository(), chapter = (await repo.getChapter(main))!;
  const locator = { chapterId: main, contentHash: chapter.contentHash, blockId: chapter.blockIds[0]!,
    offset: 7, progression: 0.4, expandedSpoilers: [] };
  await repo.saveLocator(locator); await repo.markChapterRead(main);
  await repo.setEntryRead(bookId, 'spine:0', true);
  return { chapter, locator, saved: await target() };
}

test('Library, Contents and Continue Reading reopen the exact edition without either original file', async () => {
  const { saved, chapter, locator } = await readBook();
  unlinkSync(disk('picked.epub')); unlinkSync(disk(originalPath(saved.packageId))); reopen();
  const repo = repository();
  expect(await repo.getChapter(main)).toEqual(chapter);
  expect(await repo.getLocator(main)).toEqual(locator);
  expect(await repo.getContinueReading()).toEqual(await repo.getContinueReading(bookId));
  expect(await repo.getContinueReading()).toMatchObject({ chapterId: main, storyId: bookId, currentlyListed: true });
  expect(await repo.getLastChapter()).toBe(main);
  expect(await repo.getReaderPosition(main)).toEqual({ position: 1, total: 3 });
  expect(await repo.getStory(bookId)).toMatchObject({ unread: 1, downloaded: 3 });
  expect((await repo.listChapters(bookId)).map((c) => c.id)).toEqual([0,1,2].map((n) => epubChapterId(bookId, n)));
  expect(await repo.listSavedUnlisted(bookId)).toEqual([]);
  expect(await repo.listImageWork(bookId)).toEqual([]);
  expect(await importer.manage(saved, 'remove-copy')).toMatchObject({ status: 'failed', reason: 'original' });
  expect(await repo.getChapter(main)).toEqual(chapter);
});

test('a private render reads only this edition’s validated raster and cleanup respects live sessions', async () => {
  const { chapter } = await readBook();
  const local = hostFiles(root), read = jest.spyOn(local, 'read');
  const content = createLocalContentFiles(local, async (data) => hash(data), async () => tinyPng(), randomUUID);
  const images = await repository().listChapterImages(main);
  const render = async () => content.render(chapter, null, { theme: 'paper', fontSize: 20 }, randomUUID(), null, images);
  const session = await render(), html = readFileSync(disk(session + '/index.html'), 'utf8');
  expect(html).toContain('src="source-image-0.png"');
  expect(html).toContain('src="source-image-1.png"');
  expect(html).not.toMatch(/original\.epub|<img src="(?:https?:|file:|epub\/)/);
  expect(hash(readFileSync(disk(session + '/source-image-0.png')))).toBe(hash(tinyPng()));
  const release = protectRender(local, session);
  await cleanupStoryRenders(local, bookId); expect(local.exists(session)).toBe(true);
  release(); await cleanupStoryRenders(local, bookId); expect(local.exists(session)).toBe(false);
  const file = images[0]!.file!, realPath = file.relativePath;
  for (const path of [realPath.replace(chapter.epub!.packageId, randomUUID()), 'source-assets/' + randomUUID() + '.png', '../private.png']) {
    file.relativePath = path; read.mockClear();
    const blocked = await render();
    expect(read).not.toHaveBeenCalledWith(path);
    expect(local.exists(blocked + '/source-image-0.png')).toBe(false);
  }
  file.relativePath = realPath;
  const damaged = tinyPng(); damaged[1] = 1; writeFileSync(disk(realPath), damaged);
  const missing = readFileSync(disk(await render() + '/index.html'), 'utf8');
  expect(missing).toContain('Repair images from the original EPUB');
  expect(missing).not.toMatch(/Retry Images|<img src=/);
  expect(await repository().getChapter(main)).toEqual(chapter);
});

test('repair, remove reading copy and restore keep the same progress and edition through restart', async () => {
  const { saved, locator, chapter } = await readBook();
  const path = (await repository().listChapterImages(main))[0]!.file!.relativePath;
  unlinkSync(disk(path));
  let settled = false;
  expect(await importer.manage(saved, 'repair-images', { onSettled: async () => {
    expect(isStoryBusy(bookId)).toBe(true);
    await expect(repository().markChapterRead(main)).rejects.toMatchObject({ code: 'busy' });
    settled = true;
  } })).toMatchObject({ status: 'published', cleanupPending: false });
  expect(settled).toBe(true);
  const repaired = await target();
  expect(repaired.packageId).not.toBe(saved.packageId);
  expect(hash(readFileSync(disk((await repository().listChapterImages(main))[0]!.file!.relativePath)))).toBe(hash(tinyPng()));
  expect((await repository().getChapter(main))!.html).toEqual(chapter.html);
  expect((await importer.manage(saved, 'remove-story')).status).toBe('failed');
  expect((await importer.manage(repaired, 'remove-copy')).status).toBe('published');
  reopen();
  const purged = await target();
  expect(folders()).toEqual([purged.packageId]);
  expect(hash(readFileSync(disk(originalPath(purged.packageId))))).toBe(hash(book));
  expect(files.list(attemptDirectory(purged.packageId)).some((name) => name.endsWith('.png'))).toBe(false);
  expect(await repository().getStory(bookId)).toMatchObject({ unread: 1, total: 3, downloaded: 0 });
  expect(await repository().getContinueReading()).toBeNull();
  expect(await repository().getChapter(main)).toBeNull();
  expect(await repository().getLocator(main)).toEqual(locator);
  expect(await repository().listChapterImages(main)).toEqual([]);
  expect((await importer.selectAndImport()).status).toBe('duplicate');
  expect(await repository().getChapter(main)).toBeNull();
  unlinkSync(disk('picked.epub'));
  expect((await importer.manage(purged, 'restore-copy')).status).toBe('published');
  reopen();
  expect((await repository().getChapter(main))!.html).toEqual(chapter.html);
  expect(await repository().getLocator(main)).toEqual(locator);
  expect(await repository().getContinueReading()).toMatchObject({ chapterId: main });
  expect(await repository().getStory(bookId)).toMatchObject({ unread: 1, downloaded: 3 });
  expect(await repository().listChapterImages(main)).toHaveLength(2);
}, 20000);

test('reselecting a different package cannot change a removed reading copy, an exact one restores it', async () => {
  const { saved, locator } = await readBook();
  await importer.manage(saved, 'remove-copy');
  const current = await target();
  unlinkSync(disk(originalPath(current.packageId)));
  writeFileSync(disk('picked.epub'), makeZip(epubEntries(2)));
  expect(await importer.manage(current, 'select-original')).toMatchObject({ status: 'failed', reason: 'different' });
  expect(await repository().getChapter(main)).toBeNull();
  expect(folders()).toEqual([current.packageId]);
  writeFileSync(disk('picked.epub'), book);
  expect((await importer.manage(current, 'select-original')).status).toBe('published');
  expect(await repository().getLocator(main)).toEqual(locator);
  expect(await repository().getContinueReading()).toMatchObject({ chapterId: main });
}, 15000);

test.each(['prose', 'slot', 'resource', 'recipe', 'commit', 'cancel'])('failed repair preserves the previous generation on %s mismatch', async (mode) => {
  const { saved, locator } = await readBook();
  const controller = new AbortController();
  if (mode === 'prose') await host.db.runAsync("UPDATE chapters SET html='changed' WHERE id=?", main);
  if (mode === 'slot') await host.db.runAsync("UPDATE chapter_images SET block_id='block-0001' WHERE chapter_id=? AND slot=0", main);
  if (mode === 'resource') await host.db.runAsync("UPDATE local_import_entries SET resource_sha256=? WHERE post_id='spine:1'", 'a'.repeat(64));
  if (mode === 'recipe') await host.db.runAsync("UPDATE local_imports SET importer_version='new-version'");
  if (mode === 'commit' || mode === 'cancel') atWrite('UPDATE local_imports SET package_id', () => {
    if (mode === 'commit') host.failNextCommit(); else controller.abort();
  });
  const before = await repository().getChapter(main);
  expect(await importer.manage(saved, 'repair-images', { signal: controller.signal })).toMatchObject({
    status: mode === 'cancel' ? 'cancelled' : 'failed', cleanupPending: false,
  });
  expect(await repository().getChapter(main)).toEqual(before);
  expect(await repository().getLocator(main)).toEqual(locator);
  expect(await storage().privateAttempts()).toEqual([]);
  expect(folders()).toEqual([saved.packageId]);
}, 12000);

test('a cancelled repair retries cleanup of the abandoned attempt and leaves the existing package alone', async () => {
  const { saved } = await readBook(), controller = new AbortController(), remove = files.removeFile;
  files.removeFile = () => { throw Error('locked'); };
  const result = await importer.manage(saved, 'repair-images', {
    signal: controller.signal, progress: (p) => { if (p.chapters === 1) controller.abort(); },
  });
  expect(result).toMatchObject({ status: 'cancelled', cleanupPending: true, pendingAttempt: expect.any(String) });
  expect(result.pendingAttempt).not.toBe(saved.packageId);
  expect(folders()).toHaveLength(2);
  files.removeFile = remove;
  expect(await importer.recover(result.pendingAttempt)).toEqual({ removed: 1, pending: false });
  expect(folders()).toEqual([saved.packageId]);
  expect(await target()).toEqual(saved);
});

test('full removal rolls back before COMMIT and preserves other books and the provider during cleanup retry', async () => {
  const { saved } = await readBook();
  const second = makeZip(epubEntries(2)); writeFileSync(disk('picked.epub'), second);
  await importer.selectAndImport();
  host.failNextCommit();
  expect((await importer.manage(saved, 'remove-story')).status).toBe('failed');
  expect(await target()).toEqual(saved);
  const remove = files.removeFile;
  files.removeFile = () => { throw Error('busy'); };
  expect(await importer.manage(saved, 'remove-story')).toEqual({ status: 'removed', cleanupPending: true });
  expect(await repository().getStory(bookId)).toBeNull();
  expect(await repository().getLocator(main)).toBeNull();
  expect(await repository().getContinueReading()).toBeNull();
  expect(folders()).toHaveLength(2);
  files.removeFile = remove;
  reopen();
  expect(await importer.recover(saved.packageId)).toEqual({ removed: 1, pending: false });
  expect(folders()).toHaveLength(1);
  expect(await repository().getStory(epubBookId(hash(second)))).toMatchObject({ unread: 3, downloaded: 3 });
  expect(hash(readFileSync(disk('picked.epub')))).toBe(hash(second));
}, 12000);

test('iPhone kit preserves the original passage when a matching-title repack is rejected, imported and removed', async () => {
  const original = lowWater(), repack = lowWater(true);
  expect(hash(original)).toBe('bf791762e06e40a6a450ee372ba4beca91d7e48c41710c4bdc5851fbbb6ca5f5');
  const id = epubBookId(hash(original)), other = epubBookId(hash(repack));
  expect(editionLabel(other)).toBe('Edition 1AA4DE05');
  writeFileSync(disk('picked.epub'), original);
  expect(await importer.selectAndImport()).toEqual({ status: 'published', bookId: id, cleanupPending: false });
  const entries = await repository().listContents(id);
  expect(entries.map((e) => e.title)).toEqual(['The Spare Key', 'Under the Pier', 'From the Tide Book']);
  expect(entries[2]!.role).toBe('auxiliary');
  const chapter = (await repository().getChapter(entries[1]!.id))!;
  const heading = 'The lost property office';
  const blockId = chapter.blockIds.find((block) => chapter.html.includes(`id="${block}" data-block="true">${heading}`));
  expect(blockId).toBeDefined();
  const locator = { chapterId: chapter.id, contentHash: chapter.contentHash, blockId: blockId!,
    progression: 0.4, offset: 0, expandedSpoilers: [] };
  await repository().saveLocator(locator);
  await repository().setEntryRead(id, 'spine:0', true);
  const current = async (bookId: string) => ({ bookId, packageId: (await repository().getStory(bookId))!.packageId! });
  const first = await current(id);
  expect(await importer.selectAndImport()).toEqual({ status: 'duplicate', bookId: id, cleanupPending: false });
  expect(await current(id)).toEqual(first);
  writeFileSync(disk('picked.epub'), repack);
  expect(await importer.manage(first, 'select-original')).toMatchObject({ status: 'failed', reason: 'different' });
  expect(await importer.selectAndImport()).toMatchObject({ status: 'published', bookId: other });
  expect(await repository().getStory(other)).toMatchObject({ title: 'Low Water', downloaded: 3, unread: 3 });
  expect((await repository().getChapter(epubChapterId(other, 1)))!.html).toBe(chapter.html);
  expect(await repository().getContinueReading(other)).toBeNull();
  expect(await importer.manage(await current(other), 'remove-story')).toEqual({ status: 'removed', cleanupPending: false });
  expect(hash(readFileSync(disk('picked.epub')))).toBe(hash(repack));
  unlinkSync(disk('picked.epub'));
  expect(await importer.manage(first, 'remove-copy')).toMatchObject({ status: 'published' });
  reopen();
  expect(await importer.manage(await current(id), 'restore-copy')).toMatchObject({ status: 'published' });
  reopen();
  expect(await repository().getStory(other)).toBeNull();
  expect(await repository().getStory(id)).toMatchObject({ title: 'Low Water', downloaded: 3, unread: 2 });
  expect(await repository().getLocator(chapter.id)).toEqual(locator);
  expect(await repository().getContinueReading()).toMatchObject({ storyId: id, chapterId: chapter.id });
  const local = hostFiles(root);
  const renderer = createLocalContentFiles(local, async (data) => hash(data), async () => {
    throw Error('An EPUB must render its own images.');
  }, randomUUID);
  for (const e of [entries[0]!, entries[2]!]) {
    const page = (await repository().getChapter(e.id))!;
    const dir = await renderer.render(page, null, { theme: 'paper', fontSize: 20 }, randomUUID(), null,
      await repository().listChapterImages(e.id));
    expect(hash(readFileSync(disk(dir + '/source-image-0.png')))).toBe(hash(readFileSync('assets/harbor.png')));
  }
}, 30000);

test('iPhone kit can cancel mid-book, recover once after interrupted cleanup, then publish all 300 watches', async () => {
  const bytes = harborLog(), id = epubBookId(hash(bytes));
  expect(editionLabel(id)).toBe('Edition 2400047C');
  writeFileSync(disk('picked.epub'), bytes);
  const abort = new AbortController(), remove = files.removeFile;
  files.removeFile = () => { throw Error('simulate interrupted cleanup'); };
  const cancelled = await importer.selectAndImport(abort.signal, (p) => {
    if (p.phase === 'validate' && p.chapters === 25) abort.abort();
  });
  expect(cancelled).toMatchObject({ status: 'cancelled', cleanupPending: true });
  files.removeFile = remove;
  reopen();
  expect(await repository().getStory(id)).toBeNull();
  expect(await importer.recover()).toEqual({ removed: 1, pending: false });
  expect(await importer.recover()).toEqual({ removed: 0, pending: false });
  await clean();
  expect(await importer.selectAndImport()).toEqual({ status: 'published', bookId: id, cleanupPending: false });
  reopen();
  expect(await repository().getStory(id)).toMatchObject({ title: 'Harbor Log', total: 300, downloaded: 300 });
  const rows = await repository().listContents(id);
  expect(rows.map((r) => r.title)).toEqual(Array.from({ length: 300 }, (_, i) => 'Watch ' + String(i + 1).padStart(3, '0')));
  expect(await host.db.getAllAsync('PRAGMA foreign_key_check')).toEqual([]);
}, 150000);
