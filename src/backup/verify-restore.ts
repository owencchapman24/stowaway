import type { SQLiteDatabase } from 'expo-sqlite';
import { checkpoint, context } from '../epub-spike/limits';
import { ownedDirectory } from '../importing/epub-files';
import type { SqlConnection } from '../storage/database';
import { bundledFixture, prepareLibrary } from '../storage/native-library';
import { migrate } from '../storage/migrations';
import { location, requireLibraryVersion } from '../storage/library-location';
import { exportLibraryBackup } from './library';
import { generationFiles } from './restore-files';
import { ensure } from './stream';

// Normal startup seeds the bundled sample by stable identity. Do not let an
// archive occupy these IDs with different content or rely on seed to fill gaps.
export async function checkLiveRows(db: SqlConnection) {
  const fixture = await bundledFixture();
  const samples = await db.getAllAsync<{ id: string; title: string; author: string }>(
    "SELECT id,title,author FROM stories WHERE source='fixture' LIMIT 2");
  const sample = samples[0];
  ensure(samples.length === 1 && sample?.id === fixture.id && sample.title === fixture.title &&
    sample.author === fixture.author, 'sample');
  const count = await db.getFirstAsync<{ n: number }>(
    'SELECT COUNT(*) AS n FROM threadmark_entries WHERE story_id=?', fixture.id);
  ensure(count?.n === fixture.chapters.length, 'sample length');
  for (const c of fixture.chapters) {
    ensure(await db.getFirstAsync(`SELECT 1 FROM chapters c JOIN threadmark_entries e ON e.chapter_id=c.id
      WHERE c.story_id=? AND c.id=? AND c.post_id=? AND c.title=? AND e.title=c.title AND c.position=?
      AND e.position=c.position AND e.currently_listed=1 AND c.content_hash=? AND c.image_discovery='fixture'`,
    fixture.id, c.id, c.postId, c.title, c.position, c.contentHash), 'sample chapter');
  }
  ensure(!await db.getFirstAsync(`SELECT 1 FROM stories s LEFT JOIN threadmark_entries e
    ON e.story_id=s.id AND e.currently_listed=1 GROUP BY s.id
    HAVING COUNT(e.post_id)=0 OR MIN(e.position)<>0 OR MAX(e.position)<>COUNT(e.post_id)-1 LIMIT 1`), 'manifest');
  // The Library and Contents screens load their labels as lists. Reject a
  // resealed archive that would force unbounded metadata into a single screen.
  // Charge for rows too, including counts, package IDs and object overhead.
  const labels = await db.getFirstAsync<{ bytes: number }>(`SELECT
    SUM(512 + length(CAST(id || thread_id || title || author || source_url ||
      COALESCE(primary_category_id,'') AS BLOB))) AS bytes FROM stories`);
  ensure(labels && labels.bytes <= 8 * 1024 * 1024, 'story labels');
  ensure(!await db.getFirstAsync(`SELECT 1 FROM threadmark_entries GROUP BY story_id HAVING
    SUM(256 + length(CAST(chapter_id || post_id || title || source_url AS BLOB))) > 16777216 LIMIT 1`), 'chapter labels');
}

export async function verifyRestore(db: SQLiteDatabase, id: string, root: string, checksum: string, signal: AbortSignal) {
  const space = location(id), files = generationFiles(space.documents);
  ensure(space.owned() && space.documents.uri === root, 'generation');
  await requireLibraryVersion(db);
  ensure((await db.getFirstAsync<{ integrity_check: string }>('PRAGMA integrity_check'))?.integrity_check === 'ok',
    'integrity');
  await checkLiveRows(db);
  const ctx = context(signal);
  let previous = '';
  for (;;) {
    await checkpoint(ctx, 'resource');
    const row = await db.getFirstAsync<{ package_id: string }>(
      'SELECT package_id FROM local_imports WHERE package_id>? ORDER BY package_id LIMIT 1', previous);
    if (!row) break;
    ensure(await ownedDirectory(files, row.package_id), 'package ownership');
    previous = row.package_id;
  }
  // Verify the reopened bytes before normal initialization can seed or repair anything.
  const snapshot = await exportLibraryBackup(db, files.open, async () => {}, signal);
  ensure(snapshot.checksum === checksum, 'reopened snapshot');
  await migrate(db);
  const library = await prepareLibrary(db, id, root);
  const repository = library.storage.repository;
  await repository.getPreferences();
  await repository.getAppStyle();
  await repository.listStories();
  await repository.getContinueReading();
  return library;
}
