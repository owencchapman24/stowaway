import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, constants, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { libraryBackup, libraryPreview, libraryRestore } from '../../src/backup/native';
import { backupAllowed, chooseAtLaunch, chooseLibrary } from '../../src/config/backup-session';
import { prepareContent } from '../../src/content/sanitize';
import { epubBookId, epubChapterId } from '../../src/domain/epub';
import { createSourceImageFiles } from '../../src/images/files';
import { importFile } from '../../src/importing/epub-native';
import { nativeFiles } from '../../src/storage/files';
import { createLocalContentFiles } from '../../src/storage/local-files';
import { openNativeLibrary } from '../../src/storage/native-library';
import { lowWater } from '../fixtures/epub-iphone';
import type { hostModules } from './backup-iphone-host';

const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const hash = async (value: string | Uint8Array) => digest(value);
const story = { id: 'spacebattles:thread:9001', source: 'spacebattles' as const, threadId: '9001',
  title: 'The Buoy Keeper · Sample', author: 'Stowaway Test', categoryId: '9',
  sourceUrl: 'https://forums.spacebattles.com/threads/9001/' };
const book = lowWater(), id = epubBookId(digest(book)), passage = epubChapterId(id, 1);
const preferences = { font: 'charter', theme: 'paper', fontSize: 22 } as const;
const counts = { stories: 1, editions: 1, listed: 5, available: 4, readCount: 2,
  positions: 1, unlisted: 1, images: 2, reading: 1, style: 1 };
const cid = story.id + ':post:101';
const manifest = (...posts: string[]) => ({ state: 'COMPLETE' as const, entries: posts.map(postId =>
  ({ title: postId === '101' ? 'The red buoy' : 'Watch ' + postId, postId, url: 'https://forums.spacebattles.com/posts/' + postId + '/' })) });

export async function launchPhoneTest(host: ReturnType<typeof hostModules>, launch: string) {
  const file = (name: string) => join(host.provider, name);
  const archive = file('Harbor.stowaway');
  const harbor = readFileSync(file('harbor.png'));
  const signal = new AbortController().signal;
  const personal = launch === 'personal' || launch === 'return';
  if (launch !== 'seed') {
    assert(chooseAtLaunch());
    assert(!backupAllowed());
    await assert.rejects(openNativeLibrary(), /Choose a Library/);
    assert(chooseLibrary(personal ? 'personal' : 'test'));
    assert(!chooseLibrary(personal ? 'test' : 'personal'));
    assert.equal(backupAllowed(), !personal);
  }
  if (launch === 'occupied') {
    const root = join(fileURLToPath(host.Paths.document.uri), 'stowaway-backup-test-v1');
    mkdirSync(join(root, 'documents'), { recursive: true });
    const foreign = join(root, 'test.db');
    writeFileSync(foreign, 'foreign', { flag: 'wx' });
    await assert.rejects(openNativeLibrary(), /Test storage unavailable/);
    assert.equal(readFileSync(foreign, 'utf8'), 'foreign');
    assert.deepEqual(readdirSync(root).sort(), ['documents', 'test.db']);
    return;
  }
  const current = await openNativeLibrary();
  assert.equal(current.storage.imageWarning, null);
  const repo = current.storage.repository;
  async function save() {
    const result = await libraryBackup.run(signal, () => {});
    assert.equal(result.status, 'saved');
    assert.equal(result.cleanupPending, false);
    return file(result.name);
  }

  if (personal) {
    assert.equal(current.root, undefined);
    assert.equal(current.id, 'legacy');
    assert.equal((await repo.listStories()).length, 1);
    if (launch === 'personal') await repo.savePreferences({ ...preferences, fontSize: 19 });
    assert.equal((await repo.getPreferences()).fontSize, 19);
    assert.equal((await libraryBackup.run(signal, () => {})).status, 'unavailable');
    assert.equal((await libraryPreview.run(signal, () => {})).status, 'unavailable');
    assert.equal(await libraryRestore.run({ signal, progress() {}, confirm: async () => 'replace' }), 'unavailable');
  } else if (launch === 'seed') {
    // Keep generated IDs and the two persisted timestamps stable across hosts.
    Date.now = () => 1798675200000;
    writeFileSync(file('Low-Water.epub'), book, { flag: 'wx' });
    host.choose('Low-Water.epub');
    const imported = await importFile();
    assert.equal(imported.status, 'published');
    assert.equal(imported.bookId, id);
    await repo.commitInitialManifest(story, manifest('100', '101'));
    await repo.commitDownloadedChapter(story.id, '100', await prepareContent('<p>Yesterday the light went out.</p>', hash));
    await repo.reconcileManifest(story.id, story, manifest('101', '102'), 100);
    const content = await prepareContent('<p>At daybreak the buoy flashed twice. A ferry answered.</p><img src="sample"/>', hash);
    await repo.commitDownloadedChapter(story.id, '101', content, undefined, [{
      slot: 0, blockId: content.blockIds[1]!, alt: 'The harbor', state: 'pending', reason: null,
      sourceUrl: 'https://forums.spacebattles.com/attachments/sample.png',
    }]);
    const source = createSourceImageFiles(nativeFiles(host.Paths.document.uri), hash, () => '00000000-0000-4000-8000-000000000099');
    const image = await source.stage(harbor);
    try { await repo.commitImageResults(story.id, cid, [{ slot: 0, file: image.file }]); } finally { image.release(); }
    await repo.setEntryRead(story.id, '101', true);
    await repo.setEntryRead(id, 'spine:0', true);
    await repo.savePreferences(preferences);
    await repo.saveAppStyle('classic');
    const chapter = (await repo.getChapter(passage))!;
    const block = chapter.blockIds.find(key => chapter.html.includes('id="' + key + '" data-block="true">The lost property office<'));
    assert(block);
    await repo.saveLocator({ chapterId: passage, contentHash: chapter.contentHash, blockId: block, offset: 0,
      progression: 0.36, expandedSpoilers: [] });
    copyFileSync(await save(), archive, constants.COPYFILE_EXCL);
  } else if (launch === 'reopen' || launch === 'changed') {
    assert(current.root?.includes('/stowaway-backup-test-v1/stowaway-libraries-v1/'));
    assert.notEqual(current.id, 'legacy');
    assert.equal((await repo.getContinueReading())?.chapterId, passage);
    const locator = (await repo.getLocator(passage))!;
    assert((await repo.getChapter(passage))?.html.includes('id="' + locator.blockId + '" data-block="true">The lost property office<'));
    assert.deepEqual(await repo.getPreferences(), preferences);
    assert.equal(await repo.getAppStyle(), 'classic');
    assert.equal((await repo.getStory(story.id))?.downloaded, 1);
    assert.equal((await repo.listSavedUnlisted(story.id)).length, 1);
    assert.equal((await repo.getStory(id))?.unread, launch === 'reopen' ? 2 : 3);
    const files = nativeFiles(current.root);
    const renderer = createLocalContentFiles(files, hash, async () => harbor, randomUUID);
    for (const chapter of [cid, epubChapterId(id, 0), epubChapterId(id, 2)]) {
      const dir = await renderer.render((await repo.getChapter(chapter))!, null, preferences, randomUUID(), null,
        await repo.listChapterImages(chapter));
      assert.equal(digest(await files.read(dir + '/source-image-0.png')), digest(harbor));
      assert(Buffer.from(await files.read(dir + '/index.html')).includes('src="source-image-0.png"'));
    }
    if (launch === 'reopen') {
      const saved = await save();
      assert(readFileSync(saved).equals(readFileSync(archive)));
      writeFileSync(host.exportRecord, basename(saved), { flag: 'wx' });
      await repo.setEntryRead(id, 'spine:0', false);
    } else {
      // Select the receiver's exact export, even with identical files present.
      const copy = readFileSync(host.exportRecord, 'utf8');
      assert.match(copy, /^Stowaway-\d{4}-\d\d-\d\d-[a-f0-9]{8}\.stowaway$/);
      assert(readFileSync(file(copy)).equals(readFileSync(archive)));
      host.choose(copy);
      const checked = await libraryPreview.run(signal, () => {});
      assert(checked.status === 'verified' && checked.testReport?.matchesSample);
      assert.equal(await libraryRestore.run({ signal, progress() {}, confirm: async () => 'replace' }), 'restored');
      const next = await openNativeLibrary();
      assert.notEqual(next.id, current.id);
      assert.equal((await next.storage.repository.getStory(id))?.unread, 2);
      assert.equal((await next.storage.repository.getContinueReading())?.chapterId, passage);
      await assert.rejects(repo.setEntryRead(id, 'spine:0', true));
      assert(readFileSync(file(copy)).equals(readFileSync(archive)));
      assert.equal(host.handles.size, 0);
      await next.db.closeAsync();
      return;
    }
  } else {
    // Cold startup must ignore every abandoned candidate, even a verified one.
    assert.equal(current.id, 'legacy');
    assert(current.root?.endsWith('/stowaway-backup-test-v1/documents'));
    assert.equal((await repo.listStories()).length, 1);
    assert.equal(await repo.getContinueReading(), null);
    const size = readFileSync(archive).length;
    if (launch === 'stage') {
      // A valid backup of the empty test installation must not be accepted
      // in place of the approved mixed fixture, even with native confirmation.
      const empty = await save();
      host.choose(basename(empty));
      const different = await libraryPreview.run(signal, () => {});
      assert(different.status === 'verified' && different.testReport?.matchesSample === false);
      let offered = false;
      assert.equal(await libraryRestore.run({
        signal, progress() {}, confirm: async () => { offered = true; return 'replace'; },
      }), 'sample-only');
      assert(!offered);
      host.choose('Harbor.stowaway');
      const preview = await libraryPreview.run(signal, () => {});
      assert.equal(preview.status, 'verified');
      const { testReport, ...verified } = preview;
      assert(testReport?.matchesSample && testReport.elapsedMs >= 0 && testReport.freeMiB === 1024);
      assert.deepEqual({ ...verified, counts: { ...preview.counts } }, {
        status: 'verified', cleanupPending: false, counts, bytes: size,
      });
      assert.equal((await repo.listStories()).length, 1);
      const result = await libraryRestore.run({ signal, progress() {}, confirm: async () => 'cancel' });
      assert.equal(result, 'cancelled');
      assert.equal((await repo.listStories()).length, 1);
    }
    const result = await libraryRestore.run({
      signal, async confirm(actual, bytes) {
        assert.deepEqual({ ...actual }, counts);
        assert.equal(bytes, size);
        return 'replace';
      },
      progress(phase) {
        if (launch === 'stage' && phase === 'reopening') process.exit(70);
        if (phase === 'switching') host.switching();
      },
    });
    throw Error('Expected an interrupted restore, got ' + result);
  }
  assert.equal(host.handles.size, 0);
  await current.db.closeAsync();
}
