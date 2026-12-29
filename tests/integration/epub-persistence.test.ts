import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { epubBookId, epubChapterId, type EpubChapter, type EpubImage, type EpubValidation } from '../../src/domain/epub';
import { replaceEntry } from '../../src/epub-spike/corpus';
import { epubEntries, makeZip, tinyPng, xhtml } from '../../src/epub-spike/fixtures';
import { context } from '../../src/epub-spike/limits';
import { processEpub } from '../../src/epub-spike/package';
import { validateSourceImage } from '../../src/images/validate';
import { acquireStory } from '../../src/importing/ownership';
import { createEpubStorage } from '../../src/storage/epub';
import { originalPath, imagePath } from '../../src/storage/epub-validation';
import { migrate } from '../../src/storage/migrations';
import { createRepository } from '../../src/storage/repository';
import { hostFiles } from './host-files';
import { hostSqlite } from './host-sqlite';
import { importRootUrl } from '../fixtures/import';
import { prepareContent } from '../../src/content/sanitize';
import { createSourceImageFiles } from '../../src/images/files';

const hash = (v: Uint8Array | string) => createHash('sha256').update(v).digest('hex');
const pixel = tinyPng();
const image: EpubImage = { ...validateSourceImage(pixel), digest: hash(pixel) };
const input = (bytes: Uint8Array) => ({ size: bytes.length,
  async read(at: number, n: number) { return bytes.slice(at, at + n); }, close() {} });

// Only this tiny test fixture collects chapters. M1a's synchronous callback cannot await storage.
async function sample(body = '<p>Prose</p><img src="../Images/pixel.png"/>') {
  const entries = replaceEntry(epubEntries(), 'Book/Text/main.xhtml', xhtml(body));
  const bytes = makeZip(entries), chapters: EpubChapter[] = [];
  const result = await processEpub(input(bytes), context(), { onChapter(c, s) {
    const itemId = ['front', 'main', 'end'][s.ordinal]!, resourcePath = `Book/Text/${itemId}.xhtml`;
    const resourceHash = hash(entries.find((e) => e.name === resourcePath)!.text!);
    chapters.push({ ...c, itemId, resourcePath, resourceHash, ordinal: s.ordinal, title: s.title, role: s.role,
      images: s.images.map((i) => i.state === 'accepted' ? { blockId: i.blockId, file: image } : { blockId: i.blockId, reason: i.reason! }) });
  } });
  const { packageHash, canonicalBytes, metadata } = result;
  const validation: EpubValidation = { packageHash, canonicalBytes, metadata, chapterCount: chapters.length, opfPath: 'Book/package.opf' };
  return { bytes, chapters, validation, book: epubBookId(packageHash) };
}

let folder: string, host: ReturnType<typeof hostSqlite>, files: ReturnType<typeof hostFiles>;
let storage: ReturnType<typeof createEpubStorage>, data: Awaited<ReturnType<typeof sample>>;
let opens: string[], closes: number;
const open = async (path: string) => {
  const file = input(await files.read(path));
  opens.push(path);
  return { ...file, close() { closes++; } };
};
beforeAll(async () => { data = await sample(); });
beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), 'stowaway-epub-db-'));
  host = hostSqlite(join(folder, 'library.db')); await migrate(host.db);
  files = hostFiles(join(folder, 'documents')); opens = []; closes = 0;
  storage = createEpubStorage(host.db, open);
});
afterEach(() => {
  host.close();
  if (dirname(resolve(folder)) !== resolve(tmpdir()) || !basename(folder).startsWith('stowaway-epub-db-')) throw Error('Unexpected test root.');
  rmSync(folder, { recursive: true, force: true });
  expect(closes).toBe(opens.length);
});

async function start(source = data) {
  const id = randomUUID();
  files.mkdir('epub/' + id);
  files.writeNew(originalPath(id), source.bytes);
  files.writeNew(imagePath(id, image), pixel);
  await storage.begin({ id, byteLength: source.bytes.length, packageHash: source.validation.packageHash });
  return id;
}
async function stage(source = data) {
  const id = await start(source);
  for (const chapter of source.chapters) await storage.stageChapter(id, chapter);
  return id;
}
async function ready(source = data) {
  const id = await stage(source);
  await storage.completeValidation(id, source.validation);
  return id;
}
async function privateOnly() {
  expect(await createRepository(host.db).listStories()).toEqual([]);
  expect(await storage.getPublishedBook(data.book)).toBeNull();
  for (const table of ['stories', 'chapters', 'threadmark_entries', 'chapter_images', 'local_imports', 'local_import_entries']) {
    expect(await host.db.getAllAsync(`SELECT * FROM ${table}`)).toEqual([]);
  }
  expect(await host.db.getAllAsync('PRAGMA foreign_key_check')).toEqual([]);
}
async function corrupt(id: string, change: (c: EpubChapter) => void) {
  const chapter: EpubChapter = JSON.parse(JSON.stringify(data.chapters[1]));
  change(chapter);
  await host.db.runAsync('UPDATE epub_staged_chapters SET payload=? WHERE attempt_id=? AND ordinal=1', JSON.stringify(chapter), id);
}

test('review reproduction uses actual canonical prose block 1 and image placeholder 2', async () => {
  expect(data.chapters[1]!.html).toContain('id="block-0001" data-block="true">Prose</p>');
  expect(data.chapters[1]!.images).toEqual([{ blockId: 'block-0002', file: image }]);
  const id = await ready();
  expect(await storage.inspect(id)).toEqual({ id, state: 'validated', chapters: 3 });
  await privateOnly();
  expect(await storage.publish(id)).toEqual({ status: 'published', bookId: data.book });
  expect(await storage.inspect(id)).toBeNull();
  expect(opens).toEqual([originalPath(id), imagePath(id, image)]);
  const book = await storage.getPublishedBook(data.book);
  expect(book).toMatchObject({ title: data.validation.metadata.title, packageId: id, relativePath: originalPath(id) });
  expect(await host.db.getAllAsync('SELECT chapter_id, block_id, relative_path, source_url FROM chapter_images')).toEqual([
    { chapter_id: epubChapterId(data.book, 1), block_id: 'block-0002', relative_path: imagePath(id, image), source_url: null },
  ]);
  expect(await host.db.getAllAsync('SELECT id, html, content_hash FROM chapters ORDER BY position')).toEqual(data.chapters.map((c) =>
    ({ id: epubChapterId(data.book, c.ordinal), html: c.html, content_hash: c.contentHash })));
  expect(await host.db.getAllAsync('SELECT resource_path, role, resource_sha256 FROM local_import_entries ORDER BY post_id')).toEqual(
    data.chapters.map((c) => ({ resource_path: c.resourcePath, role: c.role, resource_sha256: c.resourceHash })));
  expect(await host.db.getAllAsync('PRAGMA foreign_key_check')).toEqual([]);
  host.close(); host = hostSqlite(join(folder, 'library.db')); await migrate(host.db);
  expect(await createEpubStorage(host.db, open).getPublishedBook(data.book)).toEqual(book);
});

test.each(['block-0001', 'block-9999'])('staging rejects a prose or missing image target %s', async (blockId) => {
  const id = await start();
  await storage.stageChapter(id, data.chapters[0]!);
  await expect(storage.stageChapter(id, { ...data.chapters[1]!, images: [{ blockId, file: image }] })).rejects.toThrow('image placeholder');
  expect(await storage.inspect(id)).toMatchObject({ state: 'staging', chapters: 1 });
  await privateOnly();
});
test.each(['block-0001', 'block-9999'])('publication rechecks corrupted persisted target %s and rolls back', async (blockId) => {
  const id = await ready();
  await corrupt(id, (c) => { c.images[0]!.blockId = blockId; });
  await expect(storage.publish(id)).rejects.toThrow('image placeholder');
  await privateOnly();
  expect(await storage.inspect(id)).toMatchObject({ state: 'validated', chapters: 3 });
});

test('a failed duplicate cannot touch existing state, and a valid duplicate preserves progress and owned files', async () => {
  const first = await ready(); await storage.publish(first);
  const repo = createRepository(host.db), c = data.chapters[1]!, cid = epubChapterId(data.book, 1);
  const locator = { chapterId: cid, contentHash: c.contentHash, blockId: 'block-0001', progression: .6, offset: 12, expandedSpoilers: [] };
  const release = acquireStory(data.book);
  try {
    await expect(repo.markChapterRead(cid)).rejects.toMatchObject({ code: 'busy' });
    await expect(repo.saveLocator(locator)).rejects.toMatchObject({ code: 'busy' });
  } finally { release(); }
  await repo.markChapterRead(cid); await repo.saveLocator(locator);
  const before = await storage.getPublishedBook(data.book), next = await ready();
  await corrupt(next, (ch) => { ch.images[0]!.blockId = 'block-0001'; });
  await expect(storage.publish(next)).rejects.toThrow('image placeholder');
  await storage.abandon(next);
  const duplicate = await ready();
  expect(await storage.publish(duplicate)).toEqual({ status: 'duplicate', bookId: data.book });
  expect(await storage.inspect(duplicate)).toBeNull();
  expect(await storage.getPublishedBook(data.book)).toEqual(before);
  expect(await repo.getLocator(cid)).toEqual(locator);
  expect(await host.db.getFirstAsync('SELECT is_read FROM threadmark_entries WHERE chapter_id=?', cid)).toEqual({ is_read: 1 });
  expect(await host.db.getFirstAsync('SELECT relative_path FROM chapter_images')).toEqual({ relative_path: imagePath(first, image) });
  expect(await files.read(originalPath(first))).toEqual(data.bytes);
  await expect(storage.begin({ id: first, byteLength: data.bytes.length, packageHash: data.validation.packageHash })).rejects.toThrow('reuse');
});

test('two repositories publish an identical edition concurrently alongside a normal writer', async () => {
  const a = await ready(), b = await ready(), repo = createRepository(host.db);
  const [one, two] = await Promise.all([storage.publish(a), createEpubStorage(host.db, open).publish(b), repo.saveAppStyle('classic')]);
  expect([one.status, two.status].sort()).toEqual(['duplicate', 'published']);
  expect(await host.db.getAllAsync('SELECT id FROM stories')).toEqual([{ id: data.book }]);
  expect(await repo.getAppStyle()).toBe('classic');
});
test('a changed package with the same title is a separate edition, with repeated image bytes verified once', async () => {
  await storage.publish(await ready());
  const other = await sample('<p>New edition</p><img src="../Images/pixel.png"/><img src="../Images/pixel.png"/><img src="missing"/>');
  const id = await ready(other);
  expect(await storage.publish(id)).toEqual({ status: 'published', bookId: other.book });
  expect(other.book).not.toBe(data.book);
  expect(opens.filter((path) => path === imagePath(id, image))).toHaveLength(1);
  expect(await host.db.getAllAsync('SELECT state FROM chapter_images WHERE chapter_id=? ORDER BY slot', epubChapterId(other.book, 1))).toEqual(
    [{ state: 'downloaded' }, { state: 'downloaded' }, { state: 'omitted' }]);
  expect(await host.db.getAllAsync('SELECT id FROM stories')).toHaveLength(2);
});

test('link map must match canonical escaped href even when the substituted safe URL has the same length', async () => {
  const source = await sample('<p><a href="https://example.org/a?x=1&amp;y=2">Reference</a></p>');
  const id = await start(source);
  await storage.stageChapter(id, source.chapters[0]!);
  expect(source.chapters[1]!.links).toEqual({ 'link-1': 'https://example.org/a?x=1&y=2' });
  await expect(storage.stageChapter(id, { ...source.chapters[1]!, links: { 'link-1': 'https://example.org/b?x=1&y=2' } }))
    .rejects.toThrow('links');
  expect((await storage.publish(await ready(source))).status).toBe('published');
});

test('incomplete, cancelled and abandoned imports remain private', async () => {
  const id = await start(), controller = new AbortController(); controller.abort();
  await expect(storage.stageChapter(id, data.chapters[1]!)).rejects.toThrow('sequence');
  await expect(storage.stageChapter(id, data.chapters[0]!, controller.signal)).rejects.toThrow('cancelled');
  await storage.stageChapter(id, data.chapters[0]!);
  await expect(storage.stageChapter(id, data.chapters[0]!)).rejects.toThrow('sequence');
  await expect(storage.completeValidation(id, data.validation)).rejects.toThrow('chapter count');
  await expect(storage.publish(id)).rejects.toThrow('publication state');
  await storage.abandon(id); await storage.abandon(id);
  expect(await storage.inspect(id)).toBeNull();
  expect(await host.db.getAllAsync('SELECT * FROM epub_staged_chapters')).toEqual([]);
  await privateOnly();
});
test('a cancelled final guard and failed commit preserve a retryable staged import', async () => {
  const id = await ready(), abort = new AbortController();
  const transaction = host.db.withExclusiveTransactionAsync;
  host.db.withExclusiveTransactionAsync = (work) => transaction((tx) => work({ ...tx,
    async runAsync(sql, ...params) {
      const result = await tx.runAsync(sql, ...params);
      if (sql.startsWith('DELETE FROM epub_attempts')) abort.abort();
      return result;
    },
  }));
  await expect(storage.publish(id, abort.signal)).rejects.toThrow('cancelled');
  host.db.withExclusiveTransactionAsync = transaction;
  host.failNextCommit(); await expect(storage.publish(id)).rejects.toThrow('commit failure');
  await privateOnly();
  expect(await storage.inspect(id)).toMatchObject({ state: 'validated', chapters: 3 });
  expect((await storage.publish(id)).status).toBe('published');
});

test.each(['original', 'raster', 'digest', 'missing', 'short'])('a bad %s file prevents publication', async (mode) => {
  const id = await ready(), path = mode === 'original' ? originalPath(id) : imagePath(id, image);
  const bytes = await files.read(path);
  if (mode === 'missing') files.remove(path);
  else if (mode === 'short') files.write(path, bytes.slice(1));
  else if (mode === 'digest') {
    const wrong = { ...image, digest: 'b'.repeat(64) };
    const other = await start();
    files.writeNew(imagePath(other, wrong), pixel);
    for (const c of data.chapters) await storage.stageChapter(other, c.ordinal === 1 ?
      { ...c, images: [{ blockId: 'block-0002', file: wrong }] } : c);
    await storage.completeValidation(other, data.validation);
    await expect(storage.publish(other)).rejects.toThrow('image file');
    await privateOnly(); return;
  } else { bytes[0] = 0; files.write(path, bytes); }
  await expect(storage.publish(id)).rejects.toThrow();
  await privateOnly();
});

test.each([
  { title: '' }, { resourcePath: '../chapter' }, { resourcePath: 'Book//file' }, { resourcePath: 'Book/dir/' },
  { resourceHash: 'fake' }, { html: 'corrupt' }, { contentHash: 'a'.repeat(64) }, { sanitizerVersion: 'other' },
  { blockIds: ['block-0002'] }, { links: { 'link-1': 'javascript:bad' } }, { itemId: '' }, { role: 'ignored' },
  { images: [{ blockId: 'block-0002', file: { ...image, digest: '../assets' } }] },
  { images: [{ blockId: 'block-0002', file: { ...image, width: 0 } }] },
  { images: [{ blockId: 'block-0002', file: { ...image, byteLength: 2000001 } }] },
  { images: [{ blockId: 'block-0002', file: image }, { blockId: 'block-0002', reason: 'duplicate' }] },
])('invalid chapter %# is never staged', async (change) => {
  const id = await start(); await storage.stageChapter(id, data.chapters[0]!);
  await expect(storage.stageChapter(id, { ...data.chapters[1], ...change } as EpubChapter)).rejects.toThrow();
  expect(await storage.inspect(id)).toMatchObject({ chapters: 1 });
});

test.each([{ chapterCount: 0 }, { chapterCount: 2001 }, { canonicalBytes: 1 }, { canonicalBytes: 67108865 },
  { packageHash: 'a'.repeat(64) }, { opfPath: '../other' }, { metadata: {} }])('invalid completion %# is rejected', async (change) => {
  const id = await stage();
  await expect(storage.completeValidation(id, { ...data.validation, ...change } as EpubValidation)).rejects.toThrow();
  expect(await storage.inspect(id)).toMatchObject({ state: 'staging' });
});

test('sealed content, result, and published paths fail closed on stored changes', async () => {
  const id = await ready();
  await expect(storage.stageChapter(id, data.chapters[0]!)).rejects.toThrow('state');
  await expect(storage.completeValidation(id, data.validation)).rejects.toThrow('state');
  await corrupt(id, (c) => { c.title = 'Unexpected change'; });
  await expect(storage.publish(id)).rejects.toThrow('staged payload');
  const next = await ready();
  const changed = { ...data.validation, metadata: { ...data.validation.metadata, title: 'Modified' } };
  await host.db.runAsync('UPDATE epub_attempts SET validation=? WHERE id=?', JSON.stringify(changed), next);
  await expect(storage.publish(next)).rejects.toThrow('seal');
  await privateOnly();
  await storage.publish(await ready());
  await host.db.runAsync("UPDATE local_imports SET package_relative_path='../foreign'");
  await expect(storage.getPublishedBook(data.book)).rejects.toThrow('published reference');
});

test.each([0, -1, .25, 104857601])('rejects invalid original size %p before staging', async (byteLength) => {
  await expect(storage.begin({ id: randomUUID(), packageHash: data.validation.packageHash, byteLength })).rejects.toThrow('package');
  expect(await host.db.getAllAsync('SELECT * FROM epub_attempts')).toEqual([]);
});

test.each(['resourcePath', 'itemId'] as const)('rejects repeated spine %s before sealing', async (key) => {
  const id = await start();
  for (const c of data.chapters) await storage.stageChapter(id, c.ordinal === 2 ? { ...c, [key]: data.chapters[0]![key] } : c);
  await expect(storage.completeValidation(id, data.validation)).rejects.toThrow('spine entry');
  await privateOnly();
});

test('chapter image limits count accepted instances, leave excess omissions intact and bound pixels', async () => {
  const source = await sample('<img src="../Images/pixel.png"/>'.repeat(33));
  const main = source.chapters[1]!;
  expect(main.images).toHaveLength(33);
  expect(main.images[32]).toMatchObject({ reason: 'chapter-image-budget' });
  const id = await start(source);
  await storage.stageChapter(id, source.chapters[0]!);
  await expect(storage.stageChapter(id, { ...main, images: main.images.map(({ blockId }) => ({ blockId, file: image })) }))
    .rejects.toThrow('image budget');
  await expect(storage.stageChapter(id, { ...main, images: main.images.slice(0, 3).map(({ blockId }) =>
    ({ blockId, file: { ...image, width: 2048, height: 2048 } })) })).rejects.toThrow('image budget');
  const valid = await ready(source);
  expect((await storage.publish(valid)).status).toBe('published');
  expect(await host.db.getFirstAsync('SELECT COUNT(*) AS n FROM chapter_images')).toEqual({ n: 33 });
  expect(opens).toEqual([originalPath(valid), imagePath(valid, image)]);
});

test('foreign keys are checked even on transaction connections without enforcement', async () => {
  const id = await ready();
  await host.db.execAsync(`CREATE TRIGGER break_mapping AFTER INSERT ON local_import_entries
    BEGIN UPDATE local_import_entries SET post_id='missing' || NEW.post_id WHERE story_id=NEW.story_id AND post_id=NEW.post_id; END;`);
  await expect(storage.publish(id)).rejects.toThrow('Foreign key violation');
  await privateOnly();
  expect(await storage.inspect(id)).toMatchObject({ state: 'validated' });
});

test('legacy operations on a mixed library leave published EPUB rows and files alone', async () => {
  const id = await ready(); await storage.publish(id);
  const repo = createRepository(host.db), cid = epubChapterId(data.book, 1);
  expect(await repo.getStory(data.book)).toMatchObject({ source: 'epub', packageId: id, total: 3, downloaded: 3, unread: 3 });
  expect(await repo.getChapter(cid)).toMatchObject({ id: cid, html: data.chapters[1]!.html, epub: { packageId: id } });
  expect(await repo.listStories()).toEqual([await repo.getStory(data.book)]);
  expect((await repo.listChapters()).map((c) => c.id)).toEqual(data.chapters.map((c) => epubChapterId(data.book, c.ordinal)));
  expect((await repo.listContents(data.book)).map((c) => c.role)).toEqual(['primary','primary','auxiliary']);
  await expect(repo.replaceChapterContent(cid, data.chapters[1]!)).rejects.toThrow('Unknown chapter');
  await expect(repo.commitDownloadedChapter(data.book, 'spine:1', data.chapters[1]!)).rejects.toThrow('manifest');
  const metadata = { source: 'spacebattles' as const, id: 'spacebattles:thread:9001', threadId: '9001',
    title: 'Fixture', author: null, sourceUrl: importRootUrl, categoryId: '9' };
  const story = metadata.id;
  const manifest = { state: 'COMPLETE' as const, entries: [{ postId: '101', title: 'Article', url: 'https://forums.spacebattles.com/posts/101/' }] };
  const content = await prepareContent('<p>Article</p>', async (v) => hash(v));
  await repo.commitInitialManifest(metadata, manifest);
  await repo.commitDownloadedChapter(story, '101', content);
  await repo.reconcileManifest(story, metadata, manifest, 100);
  const sourceFiles = createSourceImageFiles(files, async (v) => hash(v), randomUUID);
  const cleanup = async () => { await sourceFiles.cleanup(() => repo.listSourceAssetReferences()); };
  await repo.manageStory(metadata, 'downloads', { cleanup });
  await repo.commitDownloadedChapter(story, '101', content);
  expect(await repo.getStory(story)).toMatchObject({ downloaded: 1 });
  await repo.manageStory(metadata, 'story', { cleanup });
  expect(await storage.getPublishedBook(data.book)).toMatchObject({ packageId: id });
  expect(await files.read(imagePath(id, image))).toEqual(pixel);
  expect(await files.read(originalPath(id))).toEqual(data.bytes);
  expect(await host.db.getAllAsync('PRAGMA foreign_key_check')).toEqual([]);
});
