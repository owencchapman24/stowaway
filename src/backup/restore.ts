import { randomUUID } from 'expo-crypto';
import { Paths } from 'expo-file-system';
import type { SQLiteDatabase } from 'expo-sqlite';
import { usingTestLibrary } from '../config/backup-session';
import { LIMITS } from '../epub-spike/limits';
import type { Seekable } from '../epub-spike/zip';
import { beginLibrarySnapshot } from '../importing/ownership';
import { suspendWrites, type SqlDatabase } from '../storage/database';
import { openOriginal, reopenGeneration } from '../storage/library-location';
import { legacy, sameSelection, selection, selectLibrary, type Selection } from '../storage/library-selection';
import { openNativeLibrary, publishLibrary, type NativeLibrary } from '../storage/native-library';
import { stageLibraryBackup } from './library';
import { previewBackup, type PreviewCounts, type PreviewPhase, type PreviewResult } from './preview';
import { allocatePreview } from './preview-storage';
import { allocateGeneration, discardGeneration } from './restore-files';
import { ensure } from './stream';
import { verifyRestore } from './verify-restore';

export type RestorePhase = PreviewPhase | 'staging' | 'reopening' | 'switching';
export type RestoreStatus = Exclude<PreviewResult['status'], 'verified'> | 'restored' | 'uncertain' | 'cleanup' | 'preview-cleanup' | 'sample-only';
export interface RestoreOptions {
  signal: AbortSignal;
  progress(phase: RestorePhase): void;
  confirm(counts: PreviewCounts, bytes: number): Promise<'replace' | 'cancel'>;
}

const available = () => Paths.availableDiskSpace;
const protectedIds = new Set<string>();
// The host acceptance run regenerates this synthetic v1 snapshot. Check it
// before allocating even a preview for a proposed test replacement.
export const sampleChecksum = 'faf7ee300889f87123ea2576f8b022d64a6ab881d5b99f58b86db34570141eef';

async function abandon(catalog: SqlDatabase, state: Selection, retry = false) {
  const id = state.pending;
  ensure(id && sameSelection(await selection(catalog), state), 'pending');
  try {
    ensure(!protectedIds.has(id), 'open generation');
    await discardGeneration(id);
  } catch (error) {
    // On a subsequent confirmed restore, leave an unremovable inactive root
    // intact and detach it. Never let an unknown file block all future restores.
    if (!retry) throw error;
  }
  const prior = { active: state.active, pending: null };
  ensure(sameSelection(await selectLibrary(catalog, state, prior), prior), 'cleanup');
}

// A single lease spans selection, review, fresh validation, publication and rebind.
// No filesystem work is required to complete a committed switch on the next launch.
export async function restoreBackup(options: RestoreOptions, active: () => boolean,
  pick: (signal: AbortSignal) => Promise<Seekable | null>): Promise<RestoreStatus> {
  const { signal, progress } = options;
  const stopped = () => signal.aborted || !active();
  const guard = () => ensure(!stopped(), 'cancelled');
  if (stopped()) return 'cancelled';
  const release = beginLibrarySnapshot();
  if (!release) return 'busy';
  let source: Seekable | null | undefined;
  let resume: (() => void) | undefined;
  let allocation: Awaited<ReturnType<typeof allocateGeneration>> | undefined;
  let catalog: SQLiteDatabase | undefined, reopened: SQLiteDatabase | undefined;
  let current: NativeLibrary | undefined;
  let attempt: Selection | undefined;
  let failure: RestoreStatus = 'storage';
  let switching = false;

  async function restore(): Promise<RestoreStatus> {
    current = await openNativeLibrary();
    resume = await suspendWrites(current.db);
    guard();
    progress('choosing');
    failure = 'picker';
    source = await pick(signal);
    if (!source || stopped()) return 'cancelled';
    const file = source;
    // Keep exactly one selected handle. The preview borrows it and disposes its
    // own cache stage before the user can confirm. Never reopen a provider path.
    let checksum = '';
    const preview = await previewBackup({
      active, available,
      pick: async () => ({ get size() { return file.size; }, read: (at, n) => file.read(at, n), close() {} }),
      allocate: digest => {
        checksum = digest;
        ensure(!usingTestLibrary() || checksum === sampleChecksum, 'sample only');
        return allocatePreview();
      },
    }, signal, progress);
    if (preview.cleanupPending) return 'preview-cleanup';
    if (usingTestLibrary() && checksum && checksum !== sampleChecksum) return 'sample-only';
    if (preview.status !== 'verified') return preview.status;
    failure = 'storage';
    guard();
    if (await options.confirm(preview.counts, preview.bytes) !== 'replace' || stopped()) return 'cancelled';
    const space = () => {
      const free = available();
      return Number.isSafeInteger(free) && free >= LIMITS.reserve + 2 * preview.bytes;
    };
    if (!space()) return 'space';
    const original = catalog = await openOriginal(true);
    const prior = { active: current.id, pending: null };
    let recorded = await selection(original);
    if (!recorded && current.id === legacy) recorded = await selectLibrary(original, null, prior, guard);
    ensure(recorded && recorded.active === current.id, 'stale session');
    guard();
    if (recorded.pending) {
      failure = 'cleanup';
      await abandon(original, recorded, true);
    }

    failure = 'invalid';
    progress('staging');
    guard();
    ensure(file.size === preview.bytes, 'selection size');
    const id = randomUUID().toLowerCase();
    const pending = { active: prior.active, pending: id };
    await stageLibraryBackup(file, async digest => {
      ensure(checksum && digest === checksum, 'selection changed');
      guard();
      failure = 'space';
      ensure(space(), 'space');
      failure = 'storage';
      ensure(id !== prior.active, 'current root');
      allocation = await allocateGeneration(id, async () => {
        const state = await selectLibrary(original, prior, pending, guard);
        ensure(sameSelection(state, pending), 'reserve generation');
        attempt = pending;
      });
      return allocation;
    }, signal);
    source = null;
    file.close();
    ensure(allocation && attempt, 'allocation');
    await allocation.close();
    guard();
    progress('reopening');
    const opened = await reopenGeneration(id);
    reopened = opened.db;
    const next = await verifyRestore(opened.db, id, opened.root, checksum, signal);
    guard();
    const target = { active: id, pending: null };
    progress('switching');
    guard();
    switching = true;
    const result = await selectLibrary(original, pending, target, guard);
    if (sameSelection(result, pending)) {
      switching = false;
      return stopped() ? 'cancelled' : 'storage';
    }
    ensure(sameSelection(result, target), 'unknown activation');
    // The authoritative pointer is now committed, even if a driver reported an
    // error or iOS backgrounded during COMMIT. Never roll it back on UI teardown.
    attempt = undefined;
    reopened = undefined;
    resume = undefined;
    publishLibrary(current, next);
    return 'restored';
  }

  let result: RestoreStatus;
  try { result = await restore(); }
  catch {
    if (switching && current) {
      // No safe deletion or further writes while the outcome is unknown.
      attempt = undefined;
      resume = undefined;
      publishLibrary(current, null);
      result = 'uncertain';
    } else result = stopped() ? 'cancelled' : failure;
  }
  try {
    try { source?.close(); } catch { result = 'picker'; }
    try {
      await allocation?.close();
      await reopened?.closeAsync();
    } catch {
      if (attempt?.pending) protectedIds.add(attempt.pending);
      if (!switching) result = 'cleanup';
    }
    if (catalog && attempt) {
      try { await abandon(catalog, attempt); } catch { result = 'cleanup'; }
    }
    if (switching && current) await current.db.closeAsync().catch(() => {});
    await catalog?.closeAsync().catch(() => {});
    return result;
  } finally {
    resume?.();
    release();
  }
}
