import { Directory, File, Paths } from 'expo-file-system';
import { openDatabaseAsync } from 'expo-sqlite';
import { isAttemptId } from './epub-validation';
import type { SqlConnection } from './database';

export const originalName = 'stowaway-s0.db';
export const generationName = 'library.db';
export const generations = 'stowaway-libraries-v1';

export function location(id: string) {
  if (!isAttemptId(id)) throw Error('Invalid Library root.');
  const parent = new Directory(Paths.document, generations);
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
