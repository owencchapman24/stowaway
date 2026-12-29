import { sha256 } from '@noble/hashes/sha2.js';
import { utf8 } from '../epub-spike/bytes';
import { hex } from '../epub-spike/hash';
import { checkpoint, checkAbort, context, LIMITS } from '../epub-spike/limits';
import type { Seekable } from '../epub-spike/zip';
import { attemptDirectory, originalPath, type OpenEpubFile } from '../storage/epub-validation';

export interface EpubFiles {
  uuid(): string;
  available(): number;
  /** Only the returned read handle belongs to the importer. Never modify the selection. */
  pick(): Promise<Seekable | null>;
  open: OpenEpubFile;
  createDirectory(path: string): void;
  create(path: string): { write(bytes: Uint8Array): void; close(): void };
  kind(path: string): 'directory' | 'file' | 'missing';
  list(path: string): string[];
  removeFile(path: string): void;
  removeEmptyDirectory(path: string): void;
}

export class ImportFileError extends Error {
  constructor(readonly reason: 'space' | 'size' | 'io') { super(reason); }
}

export function reserve(files: EpubFiles, extra = 0) {
  const bytes = files.available();
  if (!Number.isSafeInteger(bytes) || bytes < LIMITS.reserve + extra) throw new ImportFileError('space');
}

const marker = 'stowaway-v1.owner';
const signature = (id: string) => utf8('Stowaway EPUB 1\n' + id);
const imageName = /^[a-f0-9]{64}\.(png|jpeg|webp)$/;

export function markOwned(files: Pick<EpubFiles, 'create'>, id: string) {
  const out = files.create(attemptDirectory(id) + '/' + marker);
  try { out.write(signature(id)); } finally { out.close(); }
}

export function checkSelection(files: EpubFiles, source: Seekable) {
  const size = source.size;
  if (!Number.isSafeInteger(size) || size <= 0 || size > LIMITS.archive) throw new ImportFileError('size');
  reserve(files, size);
  return size;
}

export async function copyOriginal(files: EpubFiles, id: string, source: Seekable, signal?: AbortSignal) {
  const size = checkSelection(files, source);
  const path = originalPath(id), out = files.create(path), hash = sha256.create(), ctx = context(signal);
  try {
    for (let at = 0; at < size; at += LIMITS.buffer) {
      await checkpoint(ctx, 'resource');
      const length = Math.min(size - at, LIMITS.buffer), chunk = await source.read(at, length);
      checkAbort(signal);
      if (chunk.length !== length) throw new ImportFileError('io');
      hash.update(chunk);
      out.write(chunk);
    }
    if (source.size !== size) throw new ImportFileError('io');
  } finally { out.close(); }
  return { id, packageHash: hex(hash.digest()), byteLength: size };
}

export async function retainImage(files: EpubFiles, path: string, bytes: Uint8Array, signal?: AbortSignal) {
  reserve(files, bytes.length);
  const out = files.create(path), ctx = context(signal);
  try {
    for (let at = 0; at < bytes.length; at += LIMITS.buffer) {
      await checkpoint(ctx, 'resource');
      out.write(bytes.subarray(at, at + LIMITS.buffer));
    }
  } finally { out.close(); }
}

/** Recovery needs proof of ownership even for a crash before the database attempt existed. */
export async function ownedDirectory(files: Pick<EpubFiles, 'kind' | 'open'>, id: string) {
  const dir = attemptDirectory(id), path = dir + '/' + marker;
  if (files.kind(dir) !== 'directory' || files.kind(path) !== 'file') return false;
  const file = await files.open(path);
  try {
    const expected = signature(id);
    if (file.size !== expected.length) return false;
    const bytes = await file.read(0, expected.length);
    return bytes.length === expected.length && bytes.every((b, i) => b === expected[i]);
  } finally { file.close(); }
}

/** Call only for an exclusively owned, unreferenced attempt. No recursive deletes. */
export async function removeOwned(files: EpubFiles, id: string) {
  const dir = attemptDirectory(id);
  if (files.kind(dir) === 'missing') return;
  // Cleanup must finish even if import was cancelled. Yield during long scans and
  // deletions without releasing the lease, and inspect the whole directory first.
  const entries = files.list(dir), ctx = context();
  for (const name of entries) {
    await checkpoint(ctx, 'resource');
    if (!(name === marker || name === 'original.epub' || imageName.test(name)) ||
        files.kind(dir + '/' + name) !== 'file') throw new ImportFileError('io');
  }
  // Keep the marker until every payload has been removed so failed cleanup can be retried.
  for (const name of entries) if (name !== marker) {
    await checkpoint(ctx, 'resource');
    files.removeFile(dir + '/' + name);
  }
  if (entries.includes(marker)) files.removeFile(dir + '/' + marker);
  try { files.removeEmptyDirectory(dir); }
  catch (error) {
    // Leave an empty directory identifiable on the next explicit recovery.
    if (files.kind(dir) === 'directory' && files.list(dir).length === 0) markOwned(files, id);
    throw error;
  }
}
