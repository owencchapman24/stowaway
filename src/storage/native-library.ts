import { openDatabaseAsync, type SQLiteDatabase } from 'expo-sqlite';
import { Paths } from 'expo-file-system';
import * as Crypto from 'expo-crypto';
import { migrate } from './migrations';
import { compileFixture, createRepository } from './repository';
import { stageBundledImage } from './files';
import { bindRoot, replaceSession } from './library-session';
import { generations, originalName, reopenGeneration, requireLibraryVersion } from './library-location';
import { legacy, selection } from './library-selection';

export const bundledFixture = () => compileFixture(value =>
  Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, value));

export async function prepareLibrary(db: SQLiteDatabase, id: string, root?: string) {
  const repository = createRepository(db);
  const fixture = await bundledFixture();
  let asset = { relativePath: '', byteLength: 0 };
  let imageWarning: string | null = null;
  try { asset = await stageBundledImage(await repository.getAssetPath(), root); }
  catch { imageWarning = 'Local image unavailable; chapter text is still readable.'; }
  await repository.seed(fixture, asset);
  bindRoot(repository, root);
  return { db, id, root, storage: { repository, imageWarning } };
}

export type NativeLibrary = Awaited<ReturnType<typeof prepareLibrary>>;
let initialization: Promise<NativeLibrary> | null = null;

async function initialize() {
  const original = await openDatabaseAsync(originalName);
  let db: SQLiteDatabase | null = original;
  try {
    const hasRoots = Paths.info(Paths.join(Paths.document, generations)).exists;
    if (hasRoots) await requireLibraryVersion(original);
    await migrate(original);
    const state = await selection(original);
    // A missing selector after a restore must not silently open an empty or stale Library.
    if (!state && hasRoots) throw Error('Library selection missing.');
    const id = state?.active ?? legacy;
    if (id === legacy) return await prepareLibrary(original, id);
    db = null;
    await original.closeAsync();
    const current = await reopenGeneration(id);
    db = current.db;
    await requireLibraryVersion(db);
    await migrate(db);
    return await prepareLibrary(db, id, current.root);
  } catch (error) {
    await db?.closeAsync().catch(() => {});
    throw error;
  }
}

/** Only native services may access the shared writer's underlying database. */
export function openNativeLibrary() {
  initialization ??= initialize().catch((error) => { initialization = null; throw error; });
  return initialization;
}

// Publishing the checked handle and invalidating the old screen tree is synchronous.
// On unresolved commit outcome the next open must consult durable storage again.
export function publishLibrary(previous: NativeLibrary, next: NativeLibrary | null) {
  initialization = next ? Promise.resolve(next) : null;
  replaceSession(previous.storage.repository, !!next);
}
