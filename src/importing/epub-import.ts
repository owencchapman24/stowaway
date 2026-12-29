import { epubBookId, type EpubAttempt } from '../domain/epub';
import { checkAbort, checkpoint, context, EpubFailure } from '../epub-spike/limits';
import { processEpubForImport, ProcessingFailure } from '../epub-spike/package';
import type { Seekable } from '../epub-spike/zip';
import type { SqlDatabase } from '../storage/database';
import { createEpubStorage } from '../storage/epub';
import { attemptDirectory, imagePath, isAttemptId, originalPath, verifyOriginal } from '../storage/epub-validation';
import { checkSelection, copyOriginal, ImportFileError, markOwned, ownedDirectory, removeOwned, reserve, retainImage, type EpubFiles } from './epub-files';

type Storage = ReturnType<typeof createEpubStorage>;
type Reason = 'io' | 'size' | 'space' | 'invalid' | 'unsupported' | 'storage';
type Outcome = { status: 'published' | 'duplicate'; bookId: string } | { status: 'cancelled' | 'busy' | 'uncertain' }
  | { status: 'failed'; reason: Reason };
export type EpubImportResult = Outcome & { cleanupPending: boolean };
export interface RecoveryResult { removed: number; pending: boolean; }

// Reserve a UUID before any filesystem work, including the period before SQLite.begin.
// All native handles and recovery calls share these leases in the app's JS runtime.
const active = new Set<string>();

async function stage(files: EpubFiles, storage: Storage, a: EpubAttempt, signal?: AbortSignal) {
  const unused = new Set<string>();
  let sinkFailure: Reason | undefined;
  const ctx = context(signal);
  const validation = await processEpubForImport(await files.open(originalPath(a.id)), ctx, {
    async image(image, bytes) {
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

async function publish(storage: Storage, a: EpubAttempt, signal?: AbortSignal): Promise<Outcome> {
  try { return await storage.publish(a.id, signal); }
  catch (error) {
    // Expo can reject on transaction-connection close *after* a successful commit.
    // A consumed attempt alone does not distinguish publication from a duplicate.
    try {
      const bookId = epubBookId(a.packageHash);
      const book = await storage.getPublishedBook(bookId), staged = await storage.inspect(a.id);
      if (book && !staged) return { status: book.packageId === a.id ? 'published' : 'duplicate', bookId };
      if (staged && book?.packageId !== a.id) return failed(error, signal);
    } catch { /* Never infer rollback from an unavailable readback. */ }
    return { status: 'uncertain' };
  }
}

async function importSelection(storage: Storage, files: EpubFiles, source: Seekable, signal?: AbortSignal): Promise<EpubImportResult> {
  let id: string | undefined, owns = false, outcome: Outcome, cleanupPending = false;
  let fallback: Reason = 'io';
  try {
    try {
      let a: EpubAttempt;
      try {
        checkAbort(signal);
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
      await verifyOriginal(a, files.open, signal);
      checkAbort(signal);
      fallback = 'storage';
      await storage.begin(a);
      const canonicalBytes = await stage(files, storage, a, signal);
      // The staged payload and the committed rows coexist during publication.
      reserve(files, canonicalBytes);
      outcome = await publish(storage, a, signal);
    } catch (error) { outcome = failed(error, signal, fallback); }

    if (outcome.status === 'uncertain') cleanupPending = true;
    else if (id && owns && outcome.status !== 'published') {
      try {
        if (await storage.releaseUnpublished(id)) await removeOwned(files, id);
        else cleanupPending = true;
      } catch { cleanupPending = true; }
    }
    return { ...outcome, cleanupPending };
  } finally { if (id) active.delete(id); }
}

/** Pair each private filesystem root with exactly one database. Both operations are deliberate. */
export function createEpubImporter(db: SqlDatabase, files: EpubFiles) {
  const storage = createEpubStorage(db, files.open);
  let running = false;
  return {
    async selectAndImport(signal?: AbortSignal): Promise<EpubImportResult> {
      if (running) return { status: 'busy', cleanupPending: false };
      running = true;
      try {
        checkAbort(signal);
        reserve(files);
        const source = await files.pick();
        if (!source) return { status: 'cancelled', cleanupPending: false };
        return await importSelection(storage, files, source, signal);
      } catch (error) {
        return { ...failed(error, signal, 'io'), cleanupPending: false };
      } finally { running = false; }
    },

    async recover(): Promise<RecoveryResult> {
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
          await checkpoint(ctx, 'resource');
          if (!isAttemptId(id)) { result.pending = true; continue; }
          if (active.has(id)) continue;
          if (published.has(id)) { if (staged.has(id)) result.pending = true; continue; }
          active.add(id);
          try {
            const exists = files.kind(attemptDirectory(id)) !== 'missing';
            if (exists && !await ownedDirectory(files, id)) {
              if (staged.has(id)) result.pending = true;
              continue;
            }
            if (!await storage.releaseUnpublished(id)) {
              if (staged.has(id)) result.pending = true;
              continue;
            }
            if (exists) await removeOwned(files, id);
            result.removed++;
          } catch { result.pending = true; }
          finally { active.delete(id); }
        }
      } catch { result.pending = true; }
      return result;
    },
  };
}
