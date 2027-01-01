import { Directory, File, Paths } from 'expo-file-system';
import { openDatabaseAsync } from 'expo-sqlite';
import { requireLaunchChoice, usingTestLibrary } from '../config/backup-session';
import { isAttemptId } from './epub-validation';
import type { SqlConnection } from './database';

export const originalName = 'stowaway-s0.db';
export const generationName = 'library.db';
export const generations = 'stowaway-libraries-v1';

// Only an explicitly chosen test session uses these paths. Never create or
// repair a missing test marker on an existing folder, or fall back to personal.
const testRoot = () => new Directory(Paths.document, 'stowaway-backup-test-v1');
const testDatabase = 'test.db';
export function originalDocuments() {
  requireLaunchChoice();
  return usingTestLibrary() ? new Directory(testRoot(), 'documents').uri : undefined;
}

export function openOriginal(separate = false) {
  requireLaunchChoice();
  if (!usingTestLibrary()) return separate
    ? openDatabaseAsync(originalName, { useNewConnection: true }) : openDatabaseAsync(originalName);
  const root = testRoot();
  const marker = new File(root, 'test.owner');
  const signature = 'Stowaway backup test 1';
  const documents = new Directory(root, 'documents');
  if (!separate && !Paths.info(root.uri).exists) {
    root.create({ idempotent: false, overwrite: false });
    if (root.list().length) throw Error('Test folder occupied.');
    documents.create({ idempotent: false, overwrite: false });
    marker.create({ overwrite: false });
    marker.write(signature);
  } else if (!new File(root, testDatabase).exists) throw Error('Missing test database.');
  if (!documents.exists || !marker.exists || marker.size !== signature.length || marker.textSync() !== signature) {
    throw Error('Test storage unavailable.');
  }
  return openDatabaseAsync(testDatabase, { useNewConnection: true }, root.uri);
}

export function generationPath() {
  requireLaunchChoice();
  return Paths.join(usingTestLibrary() ? testRoot() : Paths.document, generations);
}

export function location(id: string) {
  if (!isAttemptId(id)) throw Error('Invalid Library root.');
  const parent = new Directory(generationPath());
  const folder = new Directory(parent, id);
  const documents = new Directory(folder, 'documents');
  const marker = new File(folder, 'library.owner');
  const signature = 'Stowaway Library 1\n' + id;
  const database = new File(folder, generationName);
  const owned = () => marker.exists && marker.size === signature.length && marker.textSync() === signature;
  return { parent, folder, documents, database, marker, signature, owned };
}

export async function reopenGeneration(id: string) {
  const space = location(id);
  // Expo would otherwise create a new empty database at a missing path.
  if (!space.owned() || !space.documents.exists || !space.database.exists || !space.database.size) {
    throw Error('Library files unavailable.');
  }
  const db = await openDatabaseAsync(generationName, { useNewConnection: true }, space.folder.uri);
  return { db, root: space.documents.uri };
}

export async function requireLibraryVersion(db: SqlConnection) {
  if ((await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version'))?.user_version !== 7) {
    throw Error('Library version unavailable.');
  }
}
