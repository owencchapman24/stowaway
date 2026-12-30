export type SqlValue = string | number | null;

/** The small SQL surface shared by Expo SQLite and the real host SQLite tests. */
export interface SqlConnection {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, ...params: SqlValue[]): Promise<unknown>;
  getFirstAsync<T>(sql: string, ...params: SqlValue[]): Promise<T | null>;
  getAllAsync<T>(sql: string, ...params: SqlValue[]): Promise<T[]>;
}

export interface SqlDatabase extends SqlConnection {
  withExclusiveTransactionAsync(work: (transaction: SqlConnection) => Promise<void>): Promise<void>;
}

/** Synchronous final guard; throwing rolls back before control returns for COMMIT. */
export type BeforeCommitGuard = () => void;

export async function exclusiveTransaction(db: SqlDatabase, work: (transaction: SqlConnection) => Promise<void>,
  beforeCommit?: BeforeCommitGuard) {
  await db.withExclusiveTransactionAsync(async (tx) => {
    await work(tx);
    // Expo opens a fresh connection and starts BEGIN before our callback. Setting
    // foreign_keys inside BEGIN is a no-op; validate references before COMMIT.
    const violation = await tx.getFirstAsync('PRAGMA foreign_key_check');
    if (violation) throw new Error('Foreign key violation; transaction rolled back.');
    beforeCommit?.();
  });
}

// Every repository on the same connection must join the same queue.
const writers = new WeakMap<SqlDatabase, ReturnType<typeof createWriter>>();
const suspended = new WeakSet<SqlDatabase>();
export function requireCurrentWriter(db: SqlDatabase) {
  if (suspended.has(db)) throw new Error('Library is changing.');
}
// Expo can start a new transaction by path even after the original connection closes.
// Install the barrier at the end of the writer queue. Only rollback may release it.
export async function suspendWrites(db: SqlDatabase) {
  let held = false;
  try {
    await serializeWrites(db)(async () => {}, () => { suspended.add(db); held = true; });
  } catch (error) {
    if (held) suspended.delete(db);
    throw error;
  }
  return () => { suspended.delete(db); };
}
export function serializeWrites(db: SqlDatabase) {
  let write = writers.get(db);
  if (!write) { write = createWriter(db); writers.set(db, write); }
  return write;
}

function createWriter(db: SqlDatabase) {
  let tail: Promise<void> = Promise.resolve();
  return function write(work: (transaction: SqlConnection) => Promise<void>, beforeCommit?: BeforeCommitGuard): Promise<void> {
    const result = tail.then(() => {
      requireCurrentWriter(db);
      return exclusiveTransaction(db, work, beforeCommit);
    });
    tail = result.catch(() => undefined);
    return result;
  };
}
