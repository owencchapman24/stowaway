import { checkStoredContent } from '../content/sanitize';
import { epubBookId, epubChapterId, isSha256 } from '../domain/epub';
import { chapterId, storyId } from '../domain/identity';
import { normalizePreferences } from '../domain/preferences';
import { hashText } from '../epub-spike/hash';
import { checkpoint, context, type Context } from '../epub-spike/limits';
import { processEpubForImport } from '../epub-spike/package';
import { placeholderBlocks } from '../images/slots';
import { classifyImageUrl } from '../images/source-url';
import { documentUrl, postIdFromLink, threadFromUrl } from '../sources/spacebattles/url';
import type { SqlConnection } from '../storage/database';
import { originalPath, validateAttempt, type OpenEpubFile } from '../storage/epub-validation';
import { ensure } from './stream';

// Only internal constant queries. Each walk keeps a single body in JS, including after restore.
async function* walk<T>(tx: SqlConnection, sql: string, ctx: Context) {
  let last = Number.MIN_SAFE_INTEGER;
  for (;;) {
    await checkpoint(ctx, 'resource');
    const row = await tx.getFirstAsync<T & { seq: number }>(sql, last);
    if (!row) return;
    ensure(Number.isSafeInteger(row.seq) && row.seq > last, 'row order');
    last = row.seq;
    yield row;
  }
}

async function checkOwners(tx: SqlConnection, ctx: Context) {
  ensure(!await tx.getFirstAsync('PRAGMA foreign_key_check'), 'foreign keys');
  ensure(!await tx.getFirstAsync(`SELECT 1 FROM chapters c LEFT JOIN threadmark_entries e
    ON e.story_id=c.story_id AND e.post_id=c.post_id AND e.chapter_id=c.id WHERE e.chapter_id IS NULL LIMIT 1`), 'chapter owner');
  ensure(!await tx.getFirstAsync(`SELECT 1 FROM stories s LEFT JOIN local_imports l ON s.id=l.story_id
    WHERE (s.source='epub') != (l.story_id IS NOT NULL) OR NOT EXISTS
    (SELECT 1 FROM threadmark_entries e WHERE e.story_id=s.id) LIMIT 1`), 'story ownership');

  type Story = { id: string; source: string; thread_id: string; source_url: string; primary_category_id: string | null };
  for await (const s of walk<Story>(tx, 'SELECT rowid AS seq,* FROM stories WHERE rowid>? ORDER BY rowid LIMIT 1', ctx)) {
    if (s.source === 'epub') {
      ensure(s.id === 'epub:' + s.thread_id && !s.source_url && s.primary_category_id === null, 'file origin');
    } else {
      ensure((s.source === 'spacebattles' || s.source === 'fixture') && s.id === storyId(s.source, s.thread_id), 'story identity');
      if (s.source === 'spacebattles') {
        ensure(threadFromUrl(s.source_url).storyId === s.id && s.primary_category_id && /^\d+$/.test(s.primary_category_id), 'thread');
        documentUrl(s.source_url, s.thread_id);
      } else ensure(!s.source_url && s.primary_category_id === null, 'fixture origin');
    }
  }

  type Entry = { story_id: string; source: string; thread_id: string; post_id: string; source_url: string;
    chapter_id: string; position: number; currently_listed: number; body: string | null; resource: string | null };
  for await (const e of walk<Entry>(tx, `SELECT e.rowid AS seq,e.*,s.source,s.thread_id,c.id AS body,r.resource_path AS resource
    FROM threadmark_entries e JOIN stories s ON s.id=e.story_id LEFT JOIN chapters c ON c.id=e.chapter_id
    LEFT JOIN local_import_entries r ON r.story_id=e.story_id AND r.post_id=e.post_id
    WHERE e.rowid>? ORDER BY e.rowid LIMIT 1`, ctx)) {
    if (e.source === 'epub') {
      ensure(e.resource && e.body && e.currently_listed === 1 && !e.source_url && e.post_id === 'spine:' + e.position &&
        e.chapter_id === epubChapterId(e.story_id, e.position), 'spine');
    } else {
      // Existing v6 bodies can use opaque historical IDs. Pending manifest entries have computed IDs.
      const historical = e.body && !/^(?:epub:|(?:spacebattles|fixture):thread:)/.test(e.chapter_id);
      ensure(!e.resource && /^[1-9]\d*$/.test(e.post_id) &&
        (historical || e.chapter_id === chapterId(e.story_id, e.post_id)), 'entry identity');
      if (e.source === 'spacebattles') {
        documentUrl(e.source_url, e.thread_id);
        const id = postIdFromLink(e.source_url, e.source_url);
        ensure(!id || id === e.post_id, 'post link');
      } else ensure(!e.source_url, 'fixture link');
    }
  }
}

function stringArray(text: string): string[] {
  const values: unknown = JSON.parse(text);
  ensure(Array.isArray(values) && values.length <= 30_000 && values.every((v) => typeof v === 'string'), 'blocks');
  return values;
}

async function checkBodies(tx: SqlConnection, ctx: Context) {
  type Body = { id: string; source: string; body_available: number; content_hash: string; sanitizer_version: string;
    html: string; links: string; block_ids: string; image_discovery: string };
  for await (const c of walk<Body>(tx, `SELECT c.rowid AS seq,c.*,s.source FROM chapters c JOIN stories s ON s.id=c.story_id
    WHERE c.rowid>? ORDER BY c.rowid LIMIT 1`, ctx)) {
    const blocks = stringArray(c.block_ids);
    if (!c.body_available) {
      ensure(!c.html && !c.content_hash && !c.sanitizer_version && !blocks.length &&
        c.links === '{}' && c.image_discovery === 'unknown', 'removed copy');
    } else {
      const safe = checkStoredContent(c.html);
      ensure(safe.sanitizerVersion === c.sanitizer_version && JSON.stringify(safe.blockIds) === c.block_ids &&
        JSON.stringify(safe.links) === c.links && await hashText(c.sanitizer_version + '\n' + c.html, ctx, 'batch') === c.content_hash,
      'canonical chapter');
    }
    const locator = await tx.getFirstAsync<{ content_hash: string; block_id: string; expanded_spoilers: string }>(
      'SELECT content_hash,block_id,expanded_spoilers FROM reading_positions WHERE chapter_id=?', c.id);
    if (locator) {
      const saved = [locator.block_id, ...stringArray(locator.expanded_spoilers)];
      const known = new Set(blocks);
      // Removed and subsequently replaced bodies can legitimately retain an older locator.
      ensure(isSha256(locator.content_hash) && saved.every((v) => /^block-\d{4,}$/.test(v)) &&
        (locator.content_hash !== c.content_hash || saved.every((v) => known.has(v))), 'reading position');
    }
    const limit = c.source === 'epub' ? blocks.length : 3000;
    const slots = await tx.getAllAsync<{ slot: number; block_id: string; source_url: string | null; state: string }>(
      'SELECT slot,block_id,source_url,state FROM chapter_images WHERE chapter_id=? ORDER BY slot LIMIT ?', c.id, limit + 1);
    if (!slots.length) continue;
    ensure(c.body_available && c.source !== 'fixture' && slots.length <= limit, 'image count');
    const places = placeholderBlocks(c.html);
    for (const [i, slot] of slots.entries()) {
      ensure(slot.slot === i && places.has(slot.block_id), 'image mapping');
      if (c.source === 'epub') ensure(slot.source_url === null, 'local image');
      else if (slot.state !== 'omitted' || slot.source_url !== null) {
        const url = slot.source_url && classifyImageUrl(slot.source_url);
        ensure(url && (slot.state === 'omitted' || !url.reason) && url.sourceUrl === slot.source_url, 'source image');
      }
    }
  }
}

// Regenerate the exact recipe against the retained package. Never accept self-consistent hashes
// alone as proof that the chapter text, resource mapping or raster belongs to that edition.
async function checkBooks(tx: SqlConnection, open: OpenEpubFile, ctx: Context) {
  type Book = { story_id: string; package_id: string; package_relative_path: string; package_sha256: string;
    package_bytes: number; importer_version: string; opf_path: string; metadata_json: string; title: string; author: string };
  for await (const b of walk<Book>(tx, `SELECT l.rowid AS seq,l.*,s.title,s.author FROM local_imports l
    JOIN stories s ON s.id=l.story_id WHERE l.rowid>? ORDER BY l.rowid LIMIT 1`, ctx)) {
    validateAttempt({ id: b.package_id, packageHash: b.package_sha256, byteLength: b.package_bytes });
    ensure(b.story_id === epubBookId(b.package_sha256) && b.package_relative_path === originalPath(b.package_id) &&
      b.importer_version === 'epub-m1a-3', 'original or importer');
    // Remove Reading Copy and Restore Reading Copy operate on the whole edition atomically.
    const state = await tx.getFirstAsync<{ n: number; available: number }>(
      'SELECT COUNT(*) AS n, SUM(body_available) AS available FROM chapters WHERE story_id=?', b.story_id);
    ensure(state && (state.available === 0 || state.available === state.n), 'partial reading copy');
    const actual = await processEpubForImport(await open(b.package_relative_path), context(ctx.signal), {
      async image() { /* The file walk checks each retained raster separately. */ },
      async chapter(chapter) {
        const id = epubChapterId(b.story_id, chapter.ordinal);
        const row = await tx.getFirstAsync<{ body_available: number; content_hash: string }>(`SELECT c.body_available,c.content_hash
          FROM chapters c JOIN threadmark_entries e ON e.chapter_id=c.id
          JOIN local_import_entries r ON e.story_id=r.story_id AND e.post_id=r.post_id
          WHERE c.id=? AND c.position=e.position AND c.title=? AND e.title=c.title
          AND r.resource_path=? AND r.resource_sha256=? AND r.opf_item_id=? AND r.role=?`,
        id, chapter.title, chapter.resourcePath, chapter.resourceHash, chapter.itemId, chapter.role);
        ensure(row, 'resource');
        if (!row.body_available) return;
        ensure(row.content_hash === chapter.contentHash, 'edition text');
        const slots = await tx.getAllAsync<{ block_id: string; digest: string | null; reason: string | null; state: string }>(
          'SELECT block_id,digest,reason,state FROM chapter_images WHERE chapter_id=? ORDER BY slot', id);
        ensure(slots.length === chapter.images.length && chapter.images.every((image, i) => {
          const slot = slots[i]!;
          return slot.block_id === image.blockId && ('file' in image ? slot.digest === image.file.digest :
            slot.state === 'omitted' && slot.reason === image.reason);
        }), 'edition images');
      },
    });
    ensure(actual.chapterCount === state.n && actual.packageHash === b.package_sha256 && actual.opfPath === b.opf_path &&
      actual.metadata.title === b.title && actual.metadata.creators.join(', ') === b.author &&
      JSON.stringify(actual.metadata) === b.metadata_json, 'edition metadata');
  }
}

export async function validateLibrary(tx: SqlConnection, open: OpenEpubFile, ctx: Context) {
  await checkOwners(tx, ctx);
  const settings = await tx.getAllAsync<{ key: string; value: string }>("SELECT * FROM settings WHERE key IN ('reading','app-style')");
  for (const { key, value } of settings) {
    if (key === 'app-style') ensure(value === 'classic' || value === 'stowaway', 'app style');
    else {
      const p = JSON.parse(value), normalized = normalizePreferences(p);
      ensure(p && p.theme === normalized.theme && p.fontSize === normalized.fontSize &&
        (p.font === undefined || p.font === normalized.font) &&
        Object.keys(p).every((name) => ['theme', 'fontSize', 'font'].includes(name)), 'preferences');
    }
  }
  await checkBodies(tx, ctx);
  await checkBooks(tx, open, ctx);
}
