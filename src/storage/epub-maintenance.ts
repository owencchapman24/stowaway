import { epubBookId, epubChapterId, isEpubBook, type EpubAttempt, type EpubChapter } from '../domain/epub';
import type { SqlConnection } from './database';
import { isAttemptId, requireValid } from './epub-validation';

export interface SavedEdition { bookId: string; packageId: string }
export type EpubReplacement = SavedEdition & { action: 'repair-images' | 'restore-copy' | 'select-original' | 'remove-copy' };
export type EpubAction = EpubReplacement['action'] | 'remove-story';

/** Compare the saved generation inside the transaction, including after native confirmation. */
export async function requireEdition(tx: SqlConnection, target: SavedEdition) {
  requireValid(isEpubBook(target.bookId) && isAttemptId(target.packageId) && await tx.getFirstAsync(
    `SELECT 1 FROM local_imports l JOIN stories s ON s.id=l.story_id WHERE l.story_id=? AND l.package_id=?
     AND s.source='epub' AND s.id='epub:' || s.thread_id`, target.bookId, target.packageId), 'saved edition');
}

export async function removeEdition(tx: SqlConnection, target: SavedEdition) {
  await requireEdition(tx, target);
  const id = target.bookId;
  // Expo's exclusive connection may have FK enforcement off. Delete children first.
  await tx.runAsync('DELETE FROM chapter_images WHERE chapter_id IN (SELECT id FROM chapters WHERE story_id=?)', id);
  await tx.runAsync('DELETE FROM reading_positions WHERE chapter_id IN (SELECT id FROM chapters WHERE story_id=?)', id);
  await tx.runAsync('DELETE FROM local_import_entries WHERE story_id=?', id);
  await tx.runAsync('DELETE FROM local_imports WHERE story_id=?', id);
  await tx.runAsync('DELETE FROM chapters WHERE story_id=?', id);
  await tx.runAsync('DELETE FROM threadmark_entries WHERE story_id=?', id);
  await tx.runAsync('DELETE FROM stories WHERE id=?', id);
}

interface SavedChapter {
  resource_path: string; resource_sha256: string; opf_item_id: string; role: string;
  body_available: number; html: string; sanitizer_version: string; content_hash: string; block_ids: string; links: string;
}

/** Never transplant a different package, rewrite readable prose or infer image slots from prose. */
export async function replaceReadingData(tx: SqlConnection, a: EpubAttempt, c: EpubChapter, action: EpubReplacement['action']) {
  const book = epubBookId(a.packageHash), id = epubChapterId(book, c.ordinal);
  const old = await tx.getFirstAsync<SavedChapter>(`SELECT r.*, c.body_available, c.html, c.sanitizer_version, c.content_hash, c.block_ids, c.links
    FROM local_import_entries r JOIN threadmark_entries e ON e.story_id=r.story_id AND e.post_id=r.post_id
    JOIN chapters c ON c.story_id=e.story_id AND c.post_id=e.post_id AND c.id=e.chapter_id
    WHERE e.story_id=? AND e.post_id=? AND e.chapter_id=? AND e.position=? AND e.currently_listed=1`,
  book, 'spine:' + c.ordinal, id, c.ordinal);
  requireValid(old && old.resource_path === c.resourcePath && old.opf_item_id === c.itemId &&
    old.resource_sha256 === c.resourceHash && old.role === c.role, 'saved resource');
  if (old.body_available) {
    requireValid(action !== 'restore-copy' && old.html === c.html && old.sanitizer_version === c.sanitizerVersion &&
      old.content_hash === c.contentHash && old.block_ids === JSON.stringify(c.blockIds) &&
      old.links === JSON.stringify(c.links), 'saved canonical text');
    const slots = await tx.getAllAsync<{ slot: number; block_id: string }>(
      'SELECT slot, block_id FROM chapter_images WHERE chapter_id=? ORDER BY slot', id);
    requireValid(slots.length === c.images.length && slots.every((row, i) =>
      row.slot === i && row.block_id === c.images[i]?.blockId), 'saved image slots');
  } else {
    requireValid(action === 'restore-copy' || action === 'select-original', 'removed reading copy');
    await tx.runAsync(`UPDATE chapters SET body_available=1, html=?, content_hash=?, sanitizer_version=?,
      block_ids=?, links=?, image_discovery='scanned' WHERE id=?`, c.html, c.contentHash, c.sanitizerVersion,
    JSON.stringify(c.blockIds), JSON.stringify(c.links), id);
  }
  await tx.runAsync('DELETE FROM chapter_images WHERE chapter_id=?', id);
  if (action === 'remove-copy') {
    await tx.runAsync(`UPDATE chapters SET body_available=0, html='', content_hash='', sanitizer_version='',
      block_ids='[]', links='{}', image_discovery='unknown' WHERE id=?`, id);
  }
  return id;
}
