import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { migrate } from '../../src/storage/migrations';
import { createRepository, compileFixture } from '../../src/storage/repository';
import { createEpubStorage } from '../../src/storage/epub';
import { hostSqlite } from './host-sqlite';

let folder: string, host: ReturnType<typeof hostSqlite>;
const fixture = () => compileFixture(async (value) => createHash('sha256').update(value).digest('hex'));
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'stowaway-v7-'));
  host = hostSqlite(join(folder, 'library.db'));
});
afterEach(() => {
  host.close();
  if (dirname(resolve(folder)) !== resolve(tmpdir()) || !basename(folder).startsWith('stowaway-v7-')) throw Error('Unexpected test root.');
  rmSync(folder, { recursive: true, force: true });
});

test.each([0, 1, 2, 3, 4, 5, 6, 7])('v%d to v7 keeps real chapter identities and supports repeated migration and seed', async (version) => {
  const repo = createRepository(host.db), book = await fixture(), asset = { relativePath: '', byteLength: 0 };
  if (version) {
    await migrate(host.db, version);
    await repo.seed(book, asset);
  }
  await migrate(host.db); await migrate(host.db);
  await repo.seed(book, asset); await repo.seed(book, asset);
  expect(await host.db.getFirstAsync('PRAGMA user_version')).toEqual({ user_version: 7 });
  expect((await repo.listContents(book.id)).map((e) => e.id)).toEqual(book.chapters.map((c) => c.id));
  expect(await host.db.getAllAsync('PRAGMA foreign_key_check')).toEqual([]);
  expect(await host.db.getAllAsync('PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }]);
});

test('v7 copies the stored chapter ID, synthesizes only pending IDs and enforces manifest constraints', async () => {
  await migrate(host.db, 6);
  const repo = createRepository(host.db), book = await fixture();
  await repo.seed(book, { relativePath: '', byteLength: 0 });
  await host.db.execAsync(`UPDATE chapters SET id='stored-identity' WHERE position=0;
    DELETE FROM chapters WHERE position=1;`);
  await migrate(host.db);
  expect((await repo.listContents(book.id)).slice(0, 2)).toMatchObject([
    { id: 'stored-identity', downloaded: true }, { id: book.chapters[1]!.id, downloaded: false },
  ]);
  await repo.markChapterRead('stored-identity');
  expect((await repo.listContents(book.id))[0]?.isRead).toBe(true);
  for (const change of ["chapter_id='stored-identity'", 'chapter_id=NULL', 'position=0', 'is_read=2', 'currently_listed=2']) {
    await expect(host.db.runAsync(`UPDATE threadmark_entries SET ${change} WHERE position=1`)).rejects.toThrow();
  }
  await host.db.runAsync('UPDATE threadmark_entries SET currently_listed=0, position=0 WHERE position=1');
  expect(await host.db.getAllAsync('PRAGMA foreign_key_check')).toEqual([]);
});

test('an ambiguous legacy ID fails the entire copy and leaves the v6 manifest intact', async () => {
  await migrate(host.db, 6);
  const book = await fixture();
  await createRepository(host.db).seed(book, { relativePath: '', byteLength: 0 });
  await host.db.runAsync('DELETE FROM chapters WHERE position=1');
  await host.db.runAsync('UPDATE chapters SET id=? WHERE position=0', book.chapters[1]!.id);
  const before = await host.db.getAllAsync('SELECT * FROM threadmark_entries');
  await expect(migrate(host.db)).rejects.toThrow('UNIQUE');
  expect(await host.db.getFirstAsync('PRAGMA user_version')).toEqual({ user_version: 6 });
  expect(await host.db.getAllAsync('SELECT * FROM threadmark_entries')).toEqual(before);
});

test('S2A v1 does not acquire staging or a manifest, and unsupported versions fail closed', async () => {
  await migrate(host.db, 1);
  const storage = createEpubStorage(host.db, async () => { throw Error('Unexpected access'); });
  await expect(storage.begin({ id: '12345678-1234-4567-8910-123456789abc', packageHash: 'a'.repeat(64), byteLength: 42 })).rejects.toThrow();
  await migrate(host.db, 1);
  expect(await host.db.getFirstAsync('PRAGMA user_version')).toEqual({ user_version: 1 });
  expect(await host.db.getAllAsync("SELECT name FROM sqlite_master WHERE name LIKE 'epub_%' OR name='threadmark_entries'")).toEqual([]);
  await host.db.execAsync('PRAGMA user_version=8');
  await expect(migrate(host.db)).rejects.toThrow('newer');
  expect(await host.db.getFirstAsync('PRAGMA user_version')).toEqual({ user_version: 8 });
});
