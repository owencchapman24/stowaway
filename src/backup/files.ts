import { sha256 } from '@noble/hashes/sha2.js';
import { HARBOR_SHA256, IMAGE_LIMITS, validatePng } from '../content/image';
import { isSha256, type EpubImage } from '../domain/epub';
import { hex } from '../epub-spike/hash';
import { checkpoint, checkAbort, type Context } from '../epub-spike/limits';
import { validateImageReference } from '../images/files';
import { SOURCE_IMAGE_LIMITS, validateSourceImage } from '../images/validate';
import { markOwned, ownedDirectory, type EpubFiles } from '../importing/epub-files';
import type { SqlConnection } from '../storage/database';
import { attemptDirectory, imagePath, originalPath, validateAttempt, type OpenEpubFile } from '../storage/epub-validation';
import { assetPath } from '../storage/local-files';
import { bounds, ensure, type Decoder, type Encoder } from './stream';

export type StageFiles = Pick<EpubFiles, 'open' | 'createDirectory' | 'create' | 'kind'>;
interface Payload { path: string; size: number; digest: string; image?: EpubImage; packageId?: string }

// The stream contains no arbitrary extraction names. Reconstruct the ordered inventory exclusively
// from validated references. The same image may appear in more than one section.
export async function inventory(tx: SqlConnection, ctx: Context) {
  const records = new Map<string, Payload>();
  let total = 0;
  function add(item: Payload) {
    const existing = records.get(item.path);
    if (existing) {
      ensure(JSON.stringify(existing) === JSON.stringify(item), 'conflicting file references');
      return;
    }
    total += item.size;
    ensure(records.size < bounds.files && total <= bounds.bytes, 'file budget');
    records.set(item.path, item);
  }
  const assets = await tx.getAllAsync<{ id: string; relative_path: string; byte_length: number }>('SELECT * FROM assets LIMIT 2');
  for (const a of assets) {
    ensure(a.id === 'harbor' && a.byte_length > 0 && a.byte_length <= IMAGE_LIMITS.maxBytes, 'fixture asset');
    add({ path: assetPath(a.relative_path), size: a.byte_length, digest: HARBOR_SHA256 });
  }
  type Original = { id: string; packageHash: string; byteLength: number; path: string; seq: number };
  let last = Number.MIN_SAFE_INTEGER;
  for (;;) {
    await checkpoint(ctx, 'resource');
    const b = await tx.getFirstAsync<Original>(`SELECT rowid AS seq,package_id AS id,package_sha256 AS packageHash,
      package_bytes AS byteLength,package_relative_path AS path FROM local_imports WHERE rowid>? ORDER BY rowid LIMIT 1`, last);
    if (!b) break;
    last = b.seq;
    validateAttempt(b);
    ensure(originalPath(b.id) === b.path, 'package path');
    add({ path: b.path, size: b.byteLength, digest: b.packageHash, packageId: b.id });
  }
  last = Number.MIN_SAFE_INTEGER;
  type ImageRow = EpubImage & { seq: number; path: string; package_id: string | null; source: string };
  for (;;) {
    await checkpoint(ctx, 'resource');
    const row = await tx.getFirstAsync<ImageRow>(`SELECT i.rowid AS seq,i.relative_path AS path,i.digest,i.format,
      i.width,i.height,i.byte_length AS byteLength,l.package_id,s.source FROM chapter_images i
      JOIN chapters c ON c.id=i.chapter_id JOIN stories s ON c.story_id=s.id
      LEFT JOIN local_imports l ON l.story_id=c.story_id WHERE i.rowid>? AND i.state='downloaded' ORDER BY i.rowid LIMIT 1`, last);
    if (!row) break;
    last = row.seq;
    const { digest, format, width, height, byteLength, path } = row;
    const image = { digest, format, width, height, byteLength };
    ensure(isSha256(digest) && byteLength > 0 && byteLength <= SOURCE_IMAGE_LIMITS.maxBytes, 'raster');
    if (row.source === 'epub') ensure(row.package_id && path === imagePath(row.package_id, image), 'edition image path');
    else {
      ensure(row.source === 'spacebattles' && !row.package_id, 'image owner');
      validateImageReference({ ...image, relativePath: path });
    }
    add({ path, size: byteLength, digest, image });
  }
  return [...records.keys()].sort().map((path) => records.get(path)!);
}

async function copy(item: Payload, read: (at: number, n: number) => Promise<Uint8Array>,
  write: (chunk: Uint8Array) => Promise<void>, ctx: Context) {
  const hash = sha256.create();
  const raster = item.packageId ? null : new Uint8Array(item.size);
  for (let at = 0; at < item.size; at += bounds.chunk) {
    await checkpoint(ctx, 'resource');
    const n = Math.min(bounds.chunk, item.size - at), chunk = await read(at, n);
    checkAbort(ctx.signal);
    ensure(chunk.length === n, 'file length');
    hash.update(chunk);
    raster?.set(chunk, at);
    await write(chunk);
  }
  ensure(hex(hash.digest()) === item.digest, 'file checksum');
  if (raster && item.image) {
    const actual = validateSourceImage(raster);
    ensure(actual.format === item.image.format && actual.width === item.image.width &&
      actual.height === item.image.height, 'raster metadata');
  } else if (raster) validatePng(raster);
}

export async function exportFiles(items: Payload[], open: OpenEpubFile, out: Encoder, ctx: Context) {
  await out.frame(['files', items.length]);
  for (const item of items) {
    checkAbort(ctx.signal);
    const file = await open(item.path);
    try {
      ensure(file.size === item.size, 'file size');
      await copy(item, (at, n) => file.read(at, n), out.bytes, ctx);
      ensure(file.size === item.size, 'file changed');
    } finally { file.close(); }
  }
}

export async function stageFiles(items: Payload[], files: StageFiles, input: Decoder) {
  const record = await input.frame(128);
  ensure(record.length === 2 && record[0] === 'files' && record[1] === items.length, 'file count');
  // Create all private directories first. Image names can sort ahead of original.epub.
  for (const item of items) {
    await checkpoint(input.ctx, 'resource');
    if (!item.packageId) continue;
    files.createDirectory(attemptDirectory(item.packageId));
    markOwned(files, item.packageId);
    ensure(await ownedDirectory(files, item.packageId), 'staged ownership');
  }
  for (const base of ['assets', 'source-assets']) {
    if (items.some((item) => item.path.startsWith(base + '/'))) files.createDirectory(base);
  }
  for (const item of items) {
    checkAbort(input.ctx.signal);
    ensure(files.kind(item.path) === 'missing', 'file collision');
    const file = files.create(item.path);
    try { await copy(item, (_, n) => input.bytes(n), async (chunk) => file.write(chunk), input.ctx); }
    finally { file.close(); }
  }
}
