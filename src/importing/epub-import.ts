import { epubBookId, type EpubAttempt } from '../domain/epub';
import { checkAbort, checkpoint, context, EpubFailure } from '../epub-spike/limits';
import { processEpubForImport, ProcessingFailure } from '../epub-spike/package';
import type { Seekable } from '../epub-spike/zip';
import type { SqlDatabase } from '../storage/database';
import { createEpubStorage } from '../storage/epub';
import type { EpubAction, EpubReplacement, SavedEdition } from '../storage/epub-maintenance';
import { acquireStory, beginLibraryWork, ImportFailure } from './ownership';
import { attemptDirectory, imagePath, isAttemptId, originalPath, verifyOriginal } from '../storage/epub-validation';
import { checkSelection, copyOriginal, ImportFileError, markOwned, ownedDirectory, removeOwned, reserve, retainImage, type EpubFiles } from './epub-files';

type Storage = ReturnType<typeof createEpubStorage>;
type Reason = 'io' | 'size' | 'space' | 'invalid' | 'unsupported' | 'storage' | 'different' | 'original' | 'version';
export type EpubProgress = { phase: 'select' | 'copy' | 'validate' | 'save'; chapters?: number };
type Progress = (progress: EpubProgress) => void;
type Outcome = { status: 'published' | 'duplicate'; bookId: string } | { status: 'cancelled' | 'busy' | 'uncertain' }
  | { status: 'failed'; reason: Reason };
export type EpubImportResult = Outcome & { cleanupPending: boolean; pendingAttempt?: string };
export type EpubActionResult = EpubImportResult | { status: 'removed'; cleanupPending: boolean; pendingAttempt?: never };
export interface RecoveryResult { removed: number; pending: boolean; }

// Reserve a UUID before any filesystem work, including the period before SQLite.begin.
// All native handles and recovery calls share these leases in the app's JS runtime.
const active = new Set<string>();

async function stage(files: EpubFiles, storage: Storage, a: EpubAttempt, signal?: AbortSignal, progress?: Progress, removing = false) {
  const unused = new Set<string>();
  let sinkFailure: Reason | undefined;
  const ctx = context(signal);
  const validation = await processEpubForImport(await files.open(originalPath(a.id)), ctx, {
    async image(image, bytes) {
      if (removing) return;
      const path = imagePath(a.id, image);
      try {
        await retainImage(files, path, bytes, signal);
        unused.add(path);
      } catch (error) {
        sinkFailure = error instanceof ImportFileError ? error.reason : 'io';
        throw error;
      }
    },
    async chapter(chapter) {
      try {
        reserve(files);
        await storage.stageChapter(a.id, chapter, signal);
        progress?.({ phase: 'validate', chapters: chapter.ordinal + 1 });
        for (const placement of chapter.images) {
          if ('file' in placement) unused.delete(imagePath(a.id, placement.file));
        }
      } catch (error) {
        sinkFailure = error instanceof ImportFileError ? error.reason : 'storage';
        throw error;
      }
    },
  }).catch((error) => {
    if (sinkFailure) throw new StageFailure(sinkFailure);
    throw error;
  });
  // M1a's global image budget counts validated bytes before the per-chapter
  // pixel limit. A resource may be omitted everywhere, or used by a later chapter.
  for (const path of unused) { await checkpoint(ctx, 'resource'); files.removeFile(path); }
  checkAbort(signal);
  reserve(files);
  await storage.completeValidation(a.id, validation, signal);
  return validation.canonicalBytes;
}

class StageFailure extends Error {
  constructor(readonly reason: Reason) { super(reason); }
}

function failed(error: unknown, signal?: AbortSignal, fallback: Reason = 'storage'): Outcome {
  if (signal?.aborted || (error instanceof EpubFailure && error.code === 'cancelled')) return { status: 'cancelled' };
  if (error instanceof ImportFileError || error instanceof StageFailure) return { status: 'failed', reason: error.reason };
  if (error instanceof ProcessingFailure) {
    if (error.origin !== 'validation') return { status: 'failed', reason: 'io' };
    return { status: 'failed', reason: ['unsupported', 'encryption', 'budget'].includes(error.code) ? 'unsupported' : 'invalid' };
  }
  return { status: 'failed', reason: fallback };
}

async function publish(storage: Storage, a: EpubAttempt, signal?: AbortSignal, change?: EpubReplacement): Promise<Outcome> {
  try { return await storage.publish(a.id, signal, change); }
  catch (error) {
    // Expo can reject on transaction-connection close *after* a successful commit.
    // A consumed attempt alone does not distinguish publication from a duplicate.
    try {
      const bookId = epubBookId(a.packageHash);
      const book = await storage.getPublishedBook(bookId), staged = await storage.inspect(a.id);
      if (book && !staged && (!change || book.packageId === a.id)) return { status: book.packageId === a.id ? 'published' : 'duplicate', bookId };
      if (staged && book?.packageId !== a.id) return failed(error, signal);
    } catch { /* Never infer rollback from an unavailable readback. */ }
    return { status: 'uncertain' };
  }
}

async function importSelection(storage: Storage, files: EpubFiles, source: Seekable, signal?: AbortSignal,
  progress?: Progress, change?: EpubReplacement): Promise<EpubImportResult> {
  let id: string | undefined, owns = false, outcome: Outcome, cleanupPending = false;
  let fallback: Reason = 'io';
  try {
    try {
      let a: EpubAttempt;
      try {
        checkAbort(signal);
        progress?.({ phase: 'copy' });
        checkSelection(files, source);
        const candidate = files.uuid();
        if (!isAttemptId(candidate) || active.has(candidate)) throw new ImportFileError('io');
        active.add(candidate); id = candidate;
        fallback = 'storage';
        if (!await storage.canAllocate(id)) throw new ImportFileError('io');
        fallback = 'io';
        checkAbort(signal);
        files.createDirectory(attemptDirectory(id));
        owns = true;
        markOwned(files, id);
        a = await copyOriginal(files, id, source, signal);
      } finally { source.close(); }
      checkAbort(signal);
      if (change && epubBookId(a.packageHash) !== change.bookId) {
        throw new StageFailure(change.action === 'select-original' ? 'different' : 'original');
      }
      progress?.({ phase: 'validate' });
      await verifyOriginal(a, files.open, signal);
      checkAbort(signal);
      fallback = 'storage';
      await storage.begin(a);
      const canonicalBytes = await stage(files, storage, a, signal, progress, change?.action === 'remove-copy');
      // The staged payload and the committed rows coexist during publication.
      reserve(files, canonicalBytes);
      progress?.({ phase: 'save' });
      outcome = await publish(storage, a, signal, change);
    } catch (error) { outcome = failed(error, signal, fallback); }

    if (outcome.status === 'uncertain') cleanupPending = true;
    else if (id && owns && outcome.status !== 'published') {
      try {
        if (await storage.releaseUnpublished(id)) await removeOwned(files, id);
        else cleanupPending = true;
      } catch { cleanupPending = true; }
    }
    // A failed replacement leaves its new UUID behind, whereas a successful
    // replacement can leave the old package behind. An uncertain commit needs both checked.
    if (change && cleanupPending && id && owns) return { ...outcome, cleanupPending, pendingAttempt: id };
    return { ...outcome, cleanupPending };
  } finally { if (id) active.delete(id); }
}

/** Pair each private filesystem root with exactly one database. Both operations are deliberate. */
export function createEpubImporter(db: SqlDatabase, files: EpubFiles) {
  const storage = createEpubStorage(db, files.open);
  let running = false;
  async function perform(target: SavedEdition, action: EpubAction, signal?: AbortSignal, progress?: Progress): Promise<EpubActionResult> {
    const { bookId, packageId } = target;
    const saved = await storage.getPublishedBook(bookId);
    if (!saved || saved.packageId !== packageId) throw new StageFailure('storage');
    checkAbort(signal);
    if (action === 'remove-story') {
      try { await storage.remove(target); }
      catch {
        // A connection can reject while closing after COMMIT.
        try {
          if (await storage.getPublishedBook(bookId)) return { status: 'failed', reason: 'storage', cleanupPending: false };
        } catch { return { status: 'uncertain', cleanupPending: true }; }
      }
      return { status: 'removed', cleanupPending: false };
    }
    if (saved.importerVersion !== 'epub-m1a-3') throw new StageFailure('version');
    reserve(files);
    let source: Seekable | null;
    if (action === 'select-original') {
      progress?.({ phase: 'select' });
      source = await files.pick();
      if (!source) return { status: 'cancelled', cleanupPending: false };
    } else {
      try { source = await files.open(saved.relativePath); }
      catch { throw new StageFailure('original'); }
    }
    // Stage in a fresh directory. Even removal of the reading copy verifies
    // reproducibility and switches to a checked original before freeing files.
    return importSelection(storage, files, source, signal, progress, { ...target, action });
  }
  return {
    async selectAndImport(signal?: AbortSignal, progress?: Progress): Promise<EpubImportResult> {
      const release = !running && beginLibraryWork();
      if (!release) return { status: 'busy', cleanupPending: false };
      running = true;
      try {
        checkAbort(signal);
        reserve(files);
        progress?.({ phase: 'select' });
        const source = await files.pick();
        if (!source) return { status: 'cancelled', cleanupPending: false };
        return await importSelection(storage, files, source, signal, progress);
      } catch (error) {
        return { ...failed(error, signal, 'io'), cleanupPending: false };
      } finally { running = false; release(); }
    },

    async manage(input: SavedEdition, action: EpubAction, options: {
      signal?: AbortSignal; progress?: Progress; onSettled?: () => Promise<void>; cleanupRenders?: () => Promise<void>;
    } = {}): Promise<EpubActionResult> {
      const target = { ...input }, id = target.packageId;
      if (running || active.has(id)) return { status: 'busy', cleanupPending: false };
      let release: () => void;
      try { release = acquireStory(target.bookId); }
      catch (error) {
        if (error instanceof ImportFailure) return { status: 'busy', cleanupPending: false };
        throw error;
      }
      running = true; active.add(id);
      try {
        const result = await perform(target, action, options.signal, options.progress);
        if (result.status === 'published' || result.status === 'removed') {
          // The old package has been detached. Never remove a referenced or unmarked file.
          try {
            if (files.kind(attemptDirectory(id)) !== 'missing') {
              if (await ownedDirectory(files, id) && await storage.releaseUnpublished(id)) await removeOwned(files, id);
              else result.cleanupPending = true;
            }
          } catch { result.cleanupPending = true; }
          try { await options.cleanupRenders?.(); } catch { result.cleanupPending = true; }
        }
        return result;
      } catch (error) { return { ...failed(error, options.signal), cleanupPending: false }; }
      finally {
        try { await options.onSettled?.(); }
        finally { active.delete(id); running = false; release(); }
      }
    },

    async recover(onlyId?: string): Promise<RecoveryResult> {
      const release = beginLibraryWork();
      if (!release) return { removed: 0, pending: true };
      const result = { removed: 0, pending: false };
      try {
        const staged = new Set(await storage.privateAttempts());
        // Skip the normal library without opening each book or taking the writer.
        // releaseUnpublished rechecks authoritative references inside the transaction.
        const published = await storage.publishedPackages();
        const root = files.kind('epub'), ctx = context();
        if (root === 'file') return { removed: 0, pending: true };
        const folders = root === 'directory' ? files.list('epub').filter(isAttemptId) : [];
        for (const id of new Set([...staged, ...folders])) {
          if (onlyId && id !== onlyId) continue;
          await checkpoint(ctx, 'resource');
          if (!isAttemptId(id)) { result.pending = true; continue; }
          if (active.has(id)) { if (onlyId) result.pending = true; continue; }
          if (published.has(id)) { if (staged.has(id)) result.pending = true; continue; }
          active.add(id);
          try {
            const exists = files.kind(attemptDirectory(id)) !== 'missing';
            if (exists && !await ownedDirectory(files, id)) {
              if (onlyId || staged.has(id)) result.pending = true;
              continue;
            }
            if (!await storage.releaseUnpublished(id)) {
              if (onlyId || staged.has(id)) result.pending = true;
              continue;
            }
            if (exists) await removeOwned(files, id);
            result.removed++;
          } catch { result.pending = true; }
          finally { active.delete(id); }
        }
      } catch { result.pending = true; }
      finally { release(); }
      return result;
    },
  };
}
