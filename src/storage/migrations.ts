import { exclusiveTransaction, type SqlDatabase } from './database';

// S2A deliberately requests v1. Only normal storage advances to v7.
export async function migrate(db: SqlDatabase, supportedVersion = 7): Promise<void> {
  if (!Number.isInteger(supportedVersion) || supportedVersion < 1 || supportedVersion > 7) throw new Error('Unsupported migration target.');
  await db.execAsync('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  await exclusiveTransaction(db, async (tx) => {
    const version = await tx.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
    if ((version?.user_version ?? 0) > supportedVersion) throw new Error('Database is newer than this app.');
    if ((version?.user_version ?? 0) < 1) await tx.execAsync(`
      CREATE TABLE stories (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, thread_id TEXT NOT NULL,
        title TEXT NOT NULL, author TEXT NOT NULL, UNIQUE(source, thread_id)
      );
      CREATE TABLE chapters (
        id TEXT PRIMARY KEY, story_id TEXT NOT NULL REFERENCES stories(id),
        post_id TEXT NOT NULL, title TEXT NOT NULL, position INTEGER NOT NULL,
        html TEXT NOT NULL, content_hash TEXT NOT NULL, sanitizer_version TEXT NOT NULL,
        block_ids TEXT NOT NULL, links TEXT NOT NULL, UNIQUE(story_id, post_id)
      );
      CREATE TABLE reading_positions (
        chapter_id TEXT PRIMARY KEY REFERENCES chapters(id), content_hash TEXT NOT NULL,
        block_id TEXT NOT NULL, block_offset REAL NOT NULL CHECK(block_offset >= 0),
        progression REAL NOT NULL CHECK(progression >= 0 AND progression <= 1),
        expanded_spoilers TEXT NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE assets (
        id TEXT PRIMARY KEY, relative_path TEXT NOT NULL, byte_length INTEGER NOT NULL
      );
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      PRAGMA user_version = 1;
    `);
    if (supportedVersion >= 2 && (version?.user_version ?? 0) < 2) await tx.execAsync(`
      ALTER TABLE stories ADD COLUMN source_url TEXT NOT NULL DEFAULT '';
      ALTER TABLE stories ADD COLUMN primary_category_id TEXT;
      CREATE TABLE threadmark_entries (
        story_id TEXT NOT NULL REFERENCES stories(id), post_id TEXT NOT NULL,
        title TEXT NOT NULL, position INTEGER NOT NULL CHECK(position >= 0),
        source_url TEXT NOT NULL,
        PRIMARY KEY(story_id, post_id), UNIQUE(story_id, position)
      );
      INSERT INTO threadmark_entries(story_id, post_id, title, position, source_url)
        SELECT story_id, post_id, title,
          ROW_NUMBER() OVER (PARTITION BY story_id ORDER BY position, id) - 1, ''
        FROM chapters;
      PRAGMA user_version = 2;
    `);
    if (supportedVersion >= 3 && (version?.user_version ?? 0) < 3) await tx.execAsync(`
      ALTER TABLE stories ADD COLUMN last_update_attempt_at INTEGER;
      ALTER TABLE stories ADD COLUMN last_update_success_at INTEGER;
      CREATE TABLE threadmark_entries_v3 (
        story_id TEXT NOT NULL REFERENCES stories(id), post_id TEXT NOT NULL,
        title TEXT NOT NULL, position INTEGER NOT NULL CHECK(position >= 0),
        source_url TEXT NOT NULL, currently_listed INTEGER NOT NULL DEFAULT 1
          CHECK(currently_listed IN (0, 1)), PRIMARY KEY(story_id, post_id)
      );
      INSERT INTO threadmark_entries_v3(story_id, post_id, title, position, source_url)
        SELECT story_id, post_id, title, position, source_url FROM threadmark_entries;
      DROP TABLE threadmark_entries;
      ALTER TABLE threadmark_entries_v3 RENAME TO threadmark_entries;
      CREATE UNIQUE INDEX current_threadmark_positions ON threadmark_entries(story_id, position)
        WHERE currently_listed = 1;
      PRAGMA user_version = 3;
    `);
    if (supportedVersion >= 4 && (version?.user_version ?? 0) < 4) await tx.execAsync(`
      ALTER TABLE chapters ADD COLUMN image_discovery TEXT NOT NULL DEFAULT 'unknown'
        CHECK(image_discovery IN ('unknown', 'scanned', 'saved-text-mismatch', 'fixture'));
      UPDATE chapters SET image_discovery = 'fixture'
        WHERE story_id IN (SELECT id FROM stories WHERE source = 'fixture');
      CREATE TABLE chapter_images (
        chapter_id TEXT NOT NULL REFERENCES chapters(id), slot INTEGER NOT NULL CHECK(slot >= 0),
        block_id TEXT NOT NULL, source_url TEXT, alt TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('pending', 'downloaded', 'omitted')), reason TEXT,
        relative_path TEXT, format TEXT CHECK(format IN ('png', 'jpeg', 'webp')),
        byte_length INTEGER, width INTEGER, height INTEGER, digest TEXT,
        PRIMARY KEY(chapter_id, slot), UNIQUE(chapter_id, block_id),
        CHECK((state = 'downloaded' AND relative_path IS NOT NULL AND format IS NOT NULL
          AND byte_length IS NOT NULL AND width IS NOT NULL AND height IS NOT NULL
          AND byte_length > 0 AND width > 0 AND height > 0 AND digest IS NOT NULL AND reason IS NULL)
          OR (state != 'downloaded' AND relative_path IS NULL AND format IS NULL
          AND byte_length IS NULL AND width IS NULL AND height IS NULL AND digest IS NULL))
      );
      PRAGMA user_version = 4;
    `);
    if (supportedVersion >= 5 && (version?.user_version ?? 0) < 5) await tx.execAsync(`
      ALTER TABLE threadmark_entries ADD COLUMN is_read INTEGER NOT NULL DEFAULT 0
        CHECK(is_read IN (0, 1));
      PRAGMA user_version = 5;
    `);
    if (supportedVersion >= 6 && (version?.user_version ?? 0) < 6) await tx.execAsync(`
      ALTER TABLE chapters ADD COLUMN body_available INTEGER NOT NULL DEFAULT 1
        CHECK(body_available IN (0, 1));
      PRAGMA user_version = 6;
    `);
    if (supportedVersion >= 7 && (version?.user_version ?? 0) < 7) await tx.execAsync(`
      -- Only the manifest leaf changes. A pending entry has an ID before its body exists.
      CREATE TABLE threadmark_entries_v7 (
        story_id TEXT NOT NULL REFERENCES stories(id), post_id TEXT NOT NULL,
        chapter_id TEXT NOT NULL UNIQUE CHECK(length(chapter_id) > 0),
        title TEXT NOT NULL, position INTEGER NOT NULL CHECK(position >= 0),
        source_url TEXT NOT NULL, currently_listed INTEGER NOT NULL DEFAULT 1 CHECK(currently_listed IN (0, 1)),
        is_read INTEGER NOT NULL DEFAULT 0 CHECK(is_read IN (0, 1)), PRIMARY KEY(story_id, post_id)
      );
      INSERT INTO threadmark_entries_v7(story_id, post_id, chapter_id, title, position, source_url, currently_listed, is_read)
        SELECT e.story_id, e.post_id, COALESCE(c.id, e.story_id || ':post:' || e.post_id),
          e.title, e.position, e.source_url, e.currently_listed, e.is_read
        FROM threadmark_entries e LEFT JOIN chapters c ON c.story_id = e.story_id AND c.post_id = e.post_id;
      DROP TABLE threadmark_entries;
      ALTER TABLE threadmark_entries_v7 RENAME TO threadmark_entries;
      CREATE UNIQUE INDEX current_threadmark_positions ON threadmark_entries(story_id, position)
        WHERE currently_listed = 1;

      CREATE TABLE local_imports (
        story_id TEXT PRIMARY KEY NOT NULL REFERENCES stories(id),
        package_id TEXT NOT NULL UNIQUE, package_relative_path TEXT NOT NULL UNIQUE,
        package_sha256 TEXT NOT NULL UNIQUE CHECK(length(package_sha256) = 64 AND package_sha256 NOT GLOB '*[^0-9a-f]*'),
        package_bytes INTEGER NOT NULL CHECK(package_bytes BETWEEN 1 AND 104857600),
        importer_version TEXT NOT NULL, opf_path TEXT NOT NULL, imported_at INTEGER NOT NULL CHECK(imported_at >= 0),
        metadata_json TEXT NOT NULL CHECK(length(CAST(metadata_json AS BLOB)) <= 65536),
        CHECK(story_id = 'epub:sha256:' || package_sha256)
      );
      CREATE TABLE local_import_entries (
        story_id TEXT NOT NULL REFERENCES local_imports(story_id), post_id TEXT NOT NULL,
        resource_path TEXT NOT NULL, opf_item_id TEXT NOT NULL,
        resource_sha256 TEXT NOT NULL CHECK(length(resource_sha256) = 64 AND resource_sha256 NOT GLOB '*[^0-9a-f]*'),
        role TEXT NOT NULL CHECK(role IN ('primary', 'auxiliary')),
        PRIMARY KEY(story_id, post_id), UNIQUE(story_id, resource_path), UNIQUE(story_id, opf_item_id),
        FOREIGN KEY(story_id, post_id) REFERENCES threadmark_entries(story_id, post_id)
      );

      -- Independent of stories until the entire import commits. Files are owned by attempt ID.
      CREATE TABLE epub_attempts (
        id TEXT PRIMARY KEY NOT NULL, package_sha256 TEXT NOT NULL CHECK(length(package_sha256) = 64),
        package_bytes INTEGER NOT NULL CHECK(package_bytes BETWEEN 1 AND 104857600),
        validation TEXT, seal TEXT, CHECK((validation IS NULL) = (seal IS NULL))
      );
      CREATE TABLE epub_staged_chapters (
        attempt_id TEXT NOT NULL REFERENCES epub_attempts(id),
        ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 0 AND 1999),
        payload TEXT NOT NULL, payload_hash TEXT NOT NULL CHECK(length(payload_hash) = 64),
        canonical_bytes INTEGER NOT NULL CHECK(canonical_bytes BETWEEN 1 AND 67108864),
        PRIMARY KEY(attempt_id, ordinal)
      );
      PRAGMA user_version = 7;
    `);
  });
}
