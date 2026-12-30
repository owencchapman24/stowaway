import { checkAbort, context, type Context } from '../epub-spike/limits';
import { serializeWrites, type SqlConnection, type SqlDatabase } from '../storage/database';
import type { OpenEpubFile } from '../storage/epub-validation';
import { migrate } from '../storage/migrations';
import { exportFiles, inventory, stageFiles, type StageFiles } from './files';
import { exportRows, stageRows } from './rows';
import { decoder, encoder, ensure, header, type BackupSource, type Encoder, type WriteBackup } from './stream';
import { validateLibrary } from './validate';

export class BackupError extends Error {
  constructor(readonly code: 'cancelled' | 'invalid' | 'occupied' | 'cleanup' | 'export') {
    super('Library backup ' + code);
  }
}

async function snapshot(tx: SqlConnection, open: OpenEpubFile, out: Encoder, ctx: Context) {
  await out.frame(header);
  const rows = await exportRows(tx, out, ctx.signal);
  const items = await inventory(tx, ctx);
  await validateLibrary(tx, open, ctx);
  await exportFiles(items, open, out, ctx);
  return { rows, files: items.length };
}

/** Stream to a fresh private temporary destination. Discard that destination on ANY failure.
 * All SQL reads use the queued transaction connection, including committed pages in the WAL.
 * Never publish an output until this resolves and the caller has successfully closed its file.
 */
export async function exportLibraryBackup(db: SqlDatabase, open: OpenEpubFile, write: WriteBackup, signal?: AbortSignal) {
  const ctx = context(signal), out = encoder(write, ctx);
  try {
    let counts: { rows: number; files: number } | undefined;
    await serializeWrites(db)(async (tx) => {
      checkAbort(signal);
      counts = await snapshot(tx, open, out, ctx);
    }, () => checkAbort(signal));
    // A failed transaction must never leave a complete-looking stream.
    ensure(counts, 'transaction');
    return { ...counts, ...await out.finish() };
  } catch { throw new BackupError(signal?.aborted ? 'cancelled' : 'export'); }
}

export interface BackupStage {
  db: SqlDatabase;
  /** Private, empty document root. All create operations must reject existing paths. */
  files: StageFiles;
  /** Include foreign and hidden entries. Never clear an existing root to satisfy this check. */
  documentsEmpty(): boolean;
  /** Mark a disposable allocation only after both emptiness checks have passed. */
  claim?(): void | Promise<void>;
  /** Close and discard only this allocation, including any uncommitted files. */
  discard(): Promise<void>;
}

/** Materialize and verify a separate, disposable v7 library. No live swap or acquisition.
 * The allocator owns cleanup until it returns. On success the caller owns the returned stage.
 * A collision rejects the target without invoking any deletion on it.
 */
export async function stageLibraryBackup(source: BackupSource, allocate: (checksum: string) => Promise<BackupStage>, signal?: AbortSignal) {
  let owned: BackupStage | undefined;
  try {
    const input = await decoder(source, signal);
    const manifest = await input.frame(128);
    ensure(manifest.length === header.length && header.every((field, i) => manifest[i] === field), 'version');
    checkAbort(signal);
    const stage = await allocate(input.checksum);
    const { db } = stage;
    if ((await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version'))?.user_version !== 0 ||
        await db.getFirstAsync('SELECT 1 FROM sqlite_master LIMIT 1') ||
        !stage.documentsEmpty()) {
      throw new BackupError('occupied');
    }
    owned = stage;
    await stage.claim?.();
    const { files } = stage;
    checkAbort(signal);
    await migrate(db);
    await serializeWrites(db)(async (tx) => {
      await stageRows(tx, input);
      ensure(!await tx.getFirstAsync('PRAGMA foreign_key_check'), 'relationships');
      await stageFiles(await inventory(tx, input.ctx), files, input);
      await input.finish();
      // Read back SQLite and the completed files. Check the exact logical export and every
      // reconstructed edition before permitting this scratch transaction to commit.
      const verify = encoder(async () => {}, input.ctx);
      await snapshot(tx, (path) => files.open(path), verify, input.ctx);
      ensure((await verify.finish()).checksum === input.checksum, 'readback');
      ensure((await tx.getFirstAsync<{ integrity_check: string }>('PRAGMA integrity_check'))?.integrity_check === 'ok', 'integrity');
    }, () => checkAbort(signal));
    checkAbort(signal);
    return stage;
  } catch (error) {
    if (owned) {
      try { await owned.discard(); }
      catch { throw new BackupError('cleanup'); }
    }
    if (error instanceof BackupError) throw error;
    throw new BackupError(signal?.aborted ? 'cancelled' : 'invalid');
  }
}
