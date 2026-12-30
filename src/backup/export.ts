import { checkAbort, context, LIMITS } from '../epub-spike/limits';
import type { Seekable } from '../epub-spike/zip';
import { beginLibrarySnapshot } from '../importing/ownership';
import { serializeWrites, type SqlDatabase } from '../storage/database';
import type { OpenEpubFile } from '../storage/epub-validation';
import { inventory } from './files';
import { exportLibraryBackup } from './library';
import { exportRows } from './rows';
import { bounds, decoder, encoder, ensure, header } from './stream';

export type ExportPhase = 'planning' | 'writing' | 'checking' | 'choosing' | 'confirming' | 'copying' | 'verifying';
export type ExportOutcome =
  | { status: 'saved'; name: string; bytes: number }
  | { status: 'unconfirmed'; name: string }
  | { status: 'unavailable' | 'busy' | 'cancelled' | 'no-folder' | 'space' | 'size' | 'export' | 'picker' | 'verification' };
export type ExportResult = ExportOutcome & { cleanupPending: boolean };

export interface TemporaryBackup {
  name: string;
  create(): { write(bytes: Uint8Array): void; close(): void };
  open(): Seekable;
  /** Selecting a folder never writes. Only the returned function can publish a new file. */
  choose(signal: AbortSignal): Promise<null | (() => Promise<Seekable>)>;
  discard(): void;
}

export interface ExportServices {
  allowed(): boolean;
  foreground(): boolean;
  library(): Promise<{ db: SqlDatabase; open: OpenEpubFile }>;
  available(): number;
  temporary(): TemporaryBackup;
  cleanup(): boolean;
}

// Count the exact v1 framing and deduplicated payloads without reading or allocating any file.
// Run after queued writes. The same Library lease spans this pass and the real export.
async function measure(db: SqlDatabase, signal: AbortSignal) {
  const ctx = context(signal);
  let size = 0;
  await serializeWrites(db)(async (tx) => {
    const counter = encoder(async (part) => { size += part.length; }, ctx);
    await counter.frame(header);
    await exportRows(tx, counter, signal);
    const items = await inventory(tx, ctx);
    await counter.frame(['files', items.length]);
    await counter.finish();
    for (const item of items) size += item.size;
  }, () => checkAbort(signal));
  return size;
}

async function verify(file: Seekable, expected: { byteLength: number; checksum: string }, signal?: AbortSignal) {
  try {
    ensure(file.size === expected.byteLength, 'length');
    // decoder checks the entire file, including its embedded trailer. Bind it to our own export.
    ensure((await decoder(file, signal)).checksum === expected.checksum, 'digest');
  } finally { file.close(); }
}

export function createBackupExport(services: ExportServices) {
  let running = false;
  function space(bytes: number) {
    const free = services.available();
    return Number.isSafeInteger(free) && free >= bytes + LIMITS.reserve;
  }

  async function run(signal: AbortSignal, progress: (phase: ExportPhase) => void): Promise<ExportResult> {
    if (!services.allowed()) return { status: 'unavailable', cleanupPending: false };
    const release = !running && beginLibrarySnapshot();
    if (!release) return { status: 'busy', cleanupPending: false };
    running = true;
    let temp: TemporaryBackup | undefined;
    let cleanupPending = false;
    let failure: ExportOutcome = { status: 'export' };
    const stopped = () => signal.aborted || !services.foreground() || !services.allowed();
    const perform = async (): Promise<ExportOutcome> => {
      if (stopped()) return { status: 'cancelled' };
      progress('planning');
      cleanupPending = !services.cleanup();
      const { db, open } = await services.library();
      checkAbort(signal);
      const bytes = await measure(db, signal);
      if (bytes > bounds.bytes) return { status: 'size' };
      if (stopped()) return { status: 'cancelled' };
      // The chosen provider may also need a local copy.
      if (!space(2 * bytes)) return { status: 'space' };
      progress('writing');
      checkAbort(signal);
      temp = services.temporary();
      const output = temp.create();
      let info: Awaited<ReturnType<typeof exportLibraryBackup>>;
      try {
        info = await exportLibraryBackup(db, open, async (part) => { output.write(part); }, signal);
      } finally { output.close(); }
      release(); // No database or source ownership during verification or interaction with Files.
      failure = { status: 'verification' };
      ensure(info.byteLength === bytes, 'plan');
      progress('checking');
      checkAbort(signal);
      await verify(temp.open(), info, signal);
      failure = { status: 'picker' };
      progress('choosing');
      if (stopped()) return { status: 'cancelled' };
      const copy = await temp.choose(signal);
      if (stopped()) return { status: 'cancelled' };
      if (!copy) return { status: 'no-folder' };

      // The cache may have changed while the system picker was open.
      failure = { status: 'verification' };
      progress('confirming');
      await verify(temp.open(), info, signal);
      if (!space(bytes)) return { status: 'space' };
      progress('copying');
      if (stopped()) return { status: 'cancelled' };
      // Publication is the point of no return. Wait for the provider, even on backgrounding.
      // Never attempt rollback or deletion in a folder owned by the user.
      failure = { status: 'unconfirmed', name: temp.name };
      const destination = await copy();
      try { progress('verifying'); } catch { /* A detached view cannot invalidate a copy. */ }
      await verify(destination, info);
      return { status: 'saved', name: temp.name, bytes };
    };

    let outcome: ExportOutcome;
    try { outcome = await perform(); }
    catch {
      const reason = failure as ExportOutcome;
      outcome = signal.aborted && reason.status !== 'unconfirmed' ? { status: 'cancelled' } : reason;
    } finally {
      release();
      try { temp?.discard(); } catch { cleanupPending = true; }
      running = false;
    }
    return { ...outcome, cleanupPending };
  }

  function cleanup() {
    if (running || !services.allowed() || !services.foreground()) return false;
    try { return services.cleanup(); } catch { return false; }
  }
  return { run, cleanup };
}
