import { epubBookId, epubChapterId, isSha256, type EpubAttempt, type EpubChapter, type EpubImage, type EpubValidation } from '../domain/epub';
import { hashText } from '../epub-spike/hash';
import { checkAbort, context, LIMITS } from '../epub-spike/limits';
import { serializeWrites, type SqlConnection, type SqlDatabase } from './database';
import { removeEdition, replaceReadingData, requireEdition, type EpubReplacement, type SavedEdition } from './epub-maintenance';
import { attemptDirectory, imagePath, originalPath, requireValid, validateAttempt, validateChapter, validateResult,
  verifyImage, verifyOriginal, type OpenEpubFile } from './epub-validation';

interface AttemptRow extends EpubAttempt { validation: string | null; seal: string | null; }
interface PublishedRow {
  id: string; title: string; author: string; packageId: string; packageHash: string;
  byteLength: number; relativePath: string; opfPath: string; importedAt: number; importerVersion: string;
}

async function attempt(tx: SqlConnection, id: string) {
  const row = await tx.getFirstAsync<AttemptRow>(`SELECT id, package_sha256 AS packageHash,
    package_bytes AS byteLength, validation, seal FROM epub_attempts WHERE id = ?`, id);
  requireValid(row && row.id === id, 'attempt');
  validateAttempt(row);
  return row;
}

async function published(tx: SqlConnection, id: string) {
  const book = await tx.getFirstAsync<PublishedRow>(`SELECT s.id, s.title, s.author, l.package_id AS packageId,
    l.package_sha256 AS packageHash, l.package_bytes AS byteLength, l.package_relative_path AS relativePath,
    l.opf_path AS opfPath, l.imported_at AS importedAt, l.importer_version AS importerVersion
    FROM local_imports l JOIN stories s ON s.id = l.story_id WHERE s.id = ? AND s.source = 'epub'`, id);
  if (book) {
    validateAttempt({ id: book.packageId, byteLength: book.byteLength, packageHash: book.packageHash });
    requireValid(epubBookId(book.packageHash) === book.id && originalPath(book.packageId) === book.relativePath, 'published reference');
  }
  return book;
}

async function clearAttempt(tx: SqlConnection, id: string) {
  // Expo's transaction connection may have foreign_keys off. Never depend on cascades.
  await tx.runAsync('DELETE FROM epub_staged_chapters WHERE attempt_id = ?', id);
  await tx.runAsync('DELETE FROM epub_attempts WHERE id = ?', id);
}

// A missing folder is not proof that an ID is free. Protect all published paths,
// including any historical/foreign references into a generated namespace.
async function referenced(tx: SqlConnection, id: string) {
  const prefix = attemptDirectory(id) + '/%';
  return !!await tx.getFirstAsync(`SELECT 1 FROM local_imports WHERE package_id = ? OR package_relative_path LIKE ?
    UNION ALL SELECT 1 FROM chapter_images WHERE relative_path LIKE ?
    UNION ALL SELECT 1 FROM assets WHERE relative_path LIKE ? LIMIT 1`, id, prefix, prefix, prefix);
}

async function writeBook(tx: SqlConnection, a: EpubAttempt, result: EpubValidation) {
  const book = epubBookId(a.packageHash), m = result.metadata;
  await tx.runAsync(`INSERT INTO stories(id, source, thread_id, title, author)
    VALUES (?, 'epub', ?, ?, ?)`, book, `sha256:${a.packageHash}`, m.title, m.creators.join(', '));
  await tx.runAsync(`INSERT INTO local_imports(story_id, package_id, package_relative_path, package_sha256, package_bytes,
    importer_version, opf_path, imported_at, metadata_json) VALUES (?, ?, ?, ?, ?, 'epub-m1a-3', ?, ?, ?)`,
  book, a.id, originalPath(a.id), a.packageHash, a.byteLength, result.opfPath, Date.now(), JSON.stringify(m));
}

async function writeChapter(tx: SqlConnection, a: EpubAttempt, c: EpubChapter, signal?: AbortSignal) {
  const book = epubBookId(a.packageHash), key = `spine:${c.ordinal}`, id = epubChapterId(book, c.ordinal);
  await tx.runAsync(`INSERT INTO threadmark_entries(story_id, post_id, chapter_id, title, position, source_url)
    VALUES (?, ?, ?, ?, ?, '')`, book, key, id, c.title, c.ordinal);
  await tx.runAsync(`INSERT INTO local_import_entries(story_id, post_id, resource_path, opf_item_id, resource_sha256, role)
    VALUES (?, ?, ?, ?, ?, ?)`, book, key, c.resourcePath, c.itemId, c.resourceHash, c.role);
  await tx.runAsync(`INSERT INTO chapters(id, story_id, post_id, title, position, html, content_hash, sanitizer_version,
    block_ids, links, image_discovery) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'scanned')`,
  id, book, key, c.title, c.ordinal, c.html, c.contentHash, c.sanitizerVersion, JSON.stringify(c.blockIds), JSON.stringify(c.links));
  await writeImages(tx, a, id, c, signal);
}

async function writeImages(tx: SqlConnection, a: EpubAttempt, id: string, c: EpubChapter, signal?: AbortSignal) {
  for (const [slot, image] of c.images.entries()) {
    checkAbort(signal);
    const f = 'file' in image ? image.file : null;
    await tx.runAsync(`INSERT INTO chapter_images(chapter_id, slot, block_id, alt, state, reason,
      relative_path, format, byte_length, width, height, digest) VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, slot, image.blockId, f ? 'downloaded' : 'omitted', 'reason' in image ? image.reason : null,
    f ? imagePath(a.id, f) : null, f?.format ?? null, f?.byteLength ?? null, f?.width ?? null, f?.height ?? null, f?.digest ?? null);
  }
}

// Bind the completed processor result to the exact ordered payloads. Keep at most
// one chapter, one image and bounded sets of keys/digests in memory.
async function walk(tx: SqlConnection, a: AttemptRow, result: EpubValidation, signal?: AbortSignal,
  publication?: { open: OpenEpubFile; insert: boolean; replacement?: EpubReplacement }) {
  validateResult(a, result);
  const count = await tx.getFirstAsync<{ n: number }>('SELECT COUNT(*) AS n FROM epub_staged_chapters WHERE attempt_id = ?', a.id);
  requireValid(count?.n === result.chapterCount, 'chapter count');
  const ctx = context(signal), images = new Map<string, EpubImage>(), resources = new Set<string>(), items = new Set<string>();
  const hashes: string[] = [];
  let canonical = 0, imageBytes = 0;
  for (let ordinal = 0; ordinal < result.chapterCount; ordinal++) {
    checkAbort(signal);
    const row = await tx.getFirstAsync<{ payload: string; payload_hash: string; canonical_bytes: number }>(
      'SELECT payload, payload_hash, canonical_bytes FROM epub_staged_chapters WHERE attempt_id = ? AND ordinal = ?', a.id, ordinal);
    requireValid(row, 'spine sequence');
    const c: EpubChapter = JSON.parse(row.payload);
    const bytes = await validateChapter(a, c, ctx);
    requireValid(c.ordinal === ordinal && bytes === row.canonical_bytes && !resources.has(c.resourcePath) && !items.has(c.itemId), 'spine entry');
    resources.add(c.resourcePath); items.add(c.itemId);
    requireValid(await hashText(row.payload, ctx, 'batch') === row.payload_hash, 'staged payload');
    hashes.push(row.payload_hash);
    canonical += bytes;
    requireValid(canonical <= result.canonicalBytes, 'canonical budget');
    for (const image of c.images) {
      if (!('file' in image)) continue;
      const f = image.file, prior = images.get(f.digest);
      if (prior) {
        requireValid(prior.width === f.width && prior.height === f.height && prior.format === f.format &&
          prior.byteLength === f.byteLength, 'shared image');
        continue;
      }
      images.set(f.digest, f); imageBytes += f.byteLength;
      requireValid(images.size <= LIMITS.images && imageBytes <= LIMITS.imageBytes, 'package image budget');
      if (publication && publication.replacement?.action !== 'remove-copy') await verifyImage(a.id, f, publication.open, ctx);
    }
    if (publication?.insert) await writeChapter(tx, a, c, signal);
    if (publication?.replacement) {
      const { action } = publication.replacement;
      const id = await replaceReadingData(tx, a, c, action);
      if (action !== 'remove-copy') await writeImages(tx, a, id, c, signal);
    }
  }
  requireValid(canonical === result.canonicalBytes, 'canonical size');
  return hashText(JSON.stringify([a.id, a.byteLength, result, hashes]), ctx);
}

/** Internal persistence boundary only. No file selection, acquisition or native composition here. */
export function createEpubStorage(db: SqlDatabase, open: OpenEpubFile) {
  const write = serializeWrites(db);
  return {
    async privateAttempts() {
      return (await db.getAllAsync<{ id: string }>('SELECT id FROM epub_attempts')).map((a) => a.id);
    },
    async publishedPackages() {
      return new Set((await db.getAllAsync<{ id: string }>('SELECT package_id AS id FROM local_imports')).map((a) => a.id));
    },
    async canAllocate(id: string) {
      return !await referenced(db, id) && !await db.getFirstAsync('SELECT 1 FROM epub_attempts WHERE id = ?', id);
    },
    /** The caller holds the attempt lease through file cleanup, strictly after COMMIT. */
    async releaseUnpublished(id: string) {
      let released = false;
      await write(async (tx) => {
        if (await referenced(tx, id)) return;
        await clearAttempt(tx, id);
        released = true;
      });
      return released;
    },
    async begin(input: EpubAttempt) {
      const a = { ...input };
      validateAttempt(a);
      await write(async (tx) => {
        requireValid(!await referenced(tx, a.id), 'attempt reuse');
        await tx.runAsync('INSERT INTO epub_attempts(id, package_sha256, package_bytes) VALUES (?, ?, ?)', a.id, a.packageHash, a.byteLength);
      });
    },
    async stageChapter(id: string, input: EpubChapter, signal?: AbortSignal) {
      const payload = JSON.stringify(input);
      await write(async (tx) => {
        const a = await attempt(tx, id);
        requireValid(a.validation === null, 'attempt state');
        const ctx = context(signal), chapter: EpubChapter = JSON.parse(payload);
        const bytes = await validateChapter(a, chapter, ctx);
        const prior = await tx.getFirstAsync<{ n: number; bytes: number }>(
          'SELECT COUNT(*) AS n, COALESCE(SUM(canonical_bytes), 0) AS bytes FROM epub_staged_chapters WHERE attempt_id = ?', id);
        requireValid(prior && prior.n === chapter.ordinal && prior.bytes + bytes <= LIMITS.canonical, 'staging sequence or budget');
        await tx.runAsync(`INSERT INTO epub_staged_chapters(attempt_id, ordinal, payload, payload_hash, canonical_bytes)
          VALUES (?, ?, ?, ?, ?)`, id, chapter.ordinal, payload, await hashText(payload, ctx), bytes);
      }, () => checkAbort(signal));
    },
    /** Call only after successful processing of the entire retained package. */
    async completeValidation(id: string, result: EpubValidation, signal?: AbortSignal) {
      const validation = JSON.stringify(result);
      await write(async (tx) => {
        const a = await attempt(tx, id);
        requireValid(a.validation === null, 'attempt state');
        const seal = await walk(tx, a, JSON.parse(validation), signal);
        await tx.runAsync('UPDATE epub_attempts SET validation = ?, seal = ? WHERE id = ?', validation, seal, id);
      }, () => checkAbort(signal));
    },
    async abandon(id: string) {
      await write((tx) => clearAttempt(tx, id));
    },
    async inspect(id: string) {
      return db.getFirstAsync<{ id: string; state: 'staging' | 'validated'; chapters: number }>(
        `SELECT a.id, CASE WHEN a.seal IS NULL THEN 'staging' ELSE 'validated' END AS state, COUNT(c.ordinal) AS chapters
         FROM epub_attempts a LEFT JOIN epub_staged_chapters c ON a.id = c.attempt_id WHERE a.id = ? GROUP BY a.id`, id);
    },
    async remove(target: SavedEdition) {
      const expected = { ...target };
      await write((tx) => removeEdition(tx, expected));
    },
    async publish(id: string, signal?: AbortSignal, change?: EpubReplacement) {
      const replacement = change && { ...change };
      let outcome!: { status: 'published' | 'duplicate'; bookId: string };
      await write(async (tx) => {
        checkAbort(signal);
        const a = await attempt(tx, id);
        requireValid(a.validation && isSha256(a.seal), 'publication state');
        const result: EpubValidation = JSON.parse(a.validation);
        validateResult(a, result);
        const bookId = epubBookId(a.packageHash), existing = await published(tx, bookId);
        if (replacement) {
          await requireEdition(tx, replacement);
          requireValid(existing && existing.id === replacement.bookId && existing.importerVersion === 'epub-m1a-3' &&
            existing.byteLength === a.byteLength && existing.opfPath === result.opfPath, 'original or import version');
          const saved = await tx.getFirstAsync<{ n: number }>('SELECT COUNT(*) AS n FROM threadmark_entries WHERE story_id=?', bookId);
          requireValid(saved?.n === result.chapterCount, 'saved spine');
        }
        await verifyOriginal(a, open, signal);
        if (!existing) await writeBook(tx, a, result);
        const seal = await walk(tx, a, result, signal, { open, insert: !existing, replacement });
        requireValid(seal === a.seal, 'validation seal');
        if (replacement) {
          await tx.runAsync('UPDATE local_imports SET package_id=?, package_relative_path=? WHERE story_id=?',
            a.id, originalPath(a.id), bookId);
        }
        await clearAttempt(tx, id);
        outcome = { status: existing && !replacement ? 'duplicate' : 'published', bookId };
      }, () => checkAbort(signal));
      return outcome;
    },
    getPublishedBook(id: string) { return published(db, id); },
  };
}
