import { openNativeLibrary } from './native-library';

/** The UI receives only the repository and bundled image status. */
export async function openStorage() {
  return (await openNativeLibrary()).storage;
}
