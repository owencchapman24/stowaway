import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
  readSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { epubBookId } from '../../src/domain/epub';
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
