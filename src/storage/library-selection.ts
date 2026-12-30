import { serializeWrites, type SqlConnection, type SqlDatabase } from './database';
import { isAttemptId } from './epub-validation';

// Only the original database owns this local setting. Both backup directions
// allowlist 'reading' and 'app-style', so an archive can never choose a root.
const key = 'stowaway.library-selection.v1';
export const legacy = 'legacy';
export interface Selection { active: string; pending: string | null }

function check({ active, pending }: Selection) {
  if ((active !== legacy && !isAttemptId(active)) ||
    (pending !== null && (!isAttemptId(pending) || pending === active))) throw Error('Invalid Library selection.');
}

export async function selection(db: SqlConnection): Promise<Selection | null> {
  const row = await db.getFirstAsync<{ value: string }>('SELECT value FROM settings WHERE key=?', key);
  if (!row) return null;
  const pair: unknown = JSON.parse(row.value);
  if (!Array.isArray(pair) || pair.length !== 2) throw Error('Invalid Library selection.');
  const state = { active: pair[0], pending: pair[1] };
  check(state);
  return state;
}

export function sameSelection(a: Selection | null, b: Selection | null) {
  return a?.active === b?.active && a?.pending === b?.pending;
}

// Never infer the outcome from the transaction promise alone. Expo may reject
// while closing a transaction connection after SQLite has committed.
export async function selectLibrary(db: SqlDatabase, from: Selection | null, to: Selection,
  guard: () => void = () => {}) {
  check(to);
  try {
    await serializeWrites(db)(async tx => {
      if (!sameSelection(await selection(tx), from)) throw Error('Stale Library selection.');
      await tx.runAsync('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
        key, JSON.stringify([to.active, to.pending]));
    }, guard);
  } catch { /* Resolve with a fresh read outside the transaction. */ }
  return selection(db);
}
