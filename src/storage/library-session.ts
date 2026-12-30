import type { Repository } from './repository';

// A repository and its files always belong to the same Library. Test and S2A
// repositories have no native binding. S2A supplies its own explicit files.
const roots = new WeakMap<Repository, string | undefined>();
const retired = new WeakSet<Repository>();
const listeners = new Set<() => void>();
let revision = 0;
let notice: 'restored' | 'uncertain' | null = null;
export const restoreNotice = () => notice;
export function dismissRestoreNotice() { notice = null; }
export const storageRevision = () => revision;
export function subscribeStorage(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function bindRoot(repository: Repository, root?: string) {
  roots.set(repository, root);
}

export function libraryRoot(repository: Repository) {
  if (retired.has(repository)) throw new Error('Library changed. Reopen the screen.');
  return roots.get(repository);
}

export function replaceSession(previous: Repository, restored: boolean) {
  retired.add(previous);
  notice = restored ? 'restored' : 'uncertain';
  revision++;
  for (const listener of listeners) {
    try { listener(); } catch { /* View teardown cannot undo a committed switch. */ }
  }
}
