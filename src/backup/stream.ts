import { sha256 } from '@noble/hashes/sha2.js';
import { decodeUtf8, utf8, view } from '../epub-spike/bytes';
import { hex } from '../epub-spike/hash';
import { checkpoint, checkAbort, context, type Context } from '../epub-spike/limits';
import type { Seekable } from '../epub-spike/zip';

// Independent backup budgets. Original EPUB and raster limits still apply per file.
export const bounds = { bytes: 2 ** 31 - 1, frame: 16 * 1024 * 1024, rows: 500_000, files: 50_000, chunk: 65536 };
export const header = ['stowaway-library', 1, 7] as const;
const trailer = 32;

export function ensure(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error('Invalid library backup: ' + reason);
}

// Both endpoints are borrowed. The caller owns the temporary output and publishes it only on success.
export type WriteBackup = (bytes: Uint8Array) => Promise<void>;
export type BackupSource = Pick<Seekable, 'read' | 'size'>;

export function encoder(write: WriteBackup, ctx: Context) {
  const sum = sha256.create();
  let size = 0;
  async function bytes(data: Uint8Array) {
    ensure(size + data.length + trailer <= bounds.bytes, 'size');
    for (let i = 0; i < data.length; i += bounds.chunk) {
      await checkpoint(ctx, 'resource');
      const chunk = data.subarray(i, i + bounds.chunk);
      sum.update(chunk);
      await write(chunk);
      size += chunk.length;
    }
  }
  return {
    bytes,
    async frame(fields: readonly unknown[]) {
      const data = utf8(JSON.stringify(fields));
      ensure(data.length <= bounds.frame, 'record size');
      const prefix = new Uint8Array(4);
      view(prefix).setUint32(0, data.length);
      await bytes(prefix);
      await bytes(data);
    },
    async finish() {
      checkAbort(ctx.signal);
      const digest = sum.digest();
      await write(digest);
      checkAbort(ctx.signal);
      return { byteLength: size + trailer, checksum: hex(digest) };
    },
  };
}

// Check the entire stream before allocating a scratch database. Hash again during decoding so a
// provider changing bytes between passes cannot substitute a different snapshot.
export async function decoder(source: BackupSource, signal?: AbortSignal) {
  const size = source.size, end = size - trailer, ctx = context(signal);
  ensure(Number.isSafeInteger(size) && size <= bounds.bytes && end >= 4, 'size');
  async function read(at: number, n: number) {
    await checkpoint(ctx, 'resource');
    ensure(at + n <= size && source.size === size && n <= bounds.chunk, 'length');
    const part = await source.read(at, n);
    checkAbort(signal);
    ensure(part.length === n && source.size === size, 'short read');
    return part;
  }
  const first = sha256.create();
  for (let at = 0; at < end; at += bounds.chunk) first.update(await read(at, Math.min(end - at, bounds.chunk)));
  const checksum = hex(first.digest());
  ensure(hex(await read(end, trailer)) === checksum, 'checksum');
  const second = sha256.create();
  let offset = 0;
  async function bytes(n: number) {
    ensure(Number.isSafeInteger(n) && n > 0 && n <= bounds.chunk && offset + n <= end, 'payload length');
    const part = await read(offset, n);
    second.update(part); offset += n;
    return part;
  }
  return {
    bytes, ctx, checksum,
    async frame(limit = bounds.frame): Promise<unknown[]> {
      const n = view(await bytes(4)).getUint32(0);
      ensure(n >= 2 && n <= limit && offset + n <= end, 'record length');
      const data = new Uint8Array(n);
      for (let i = 0; i < n; i += bounds.chunk) data.set(await bytes(Math.min(bounds.chunk, n - i)), i);
      const value: unknown = JSON.parse(decodeUtf8(data));
      ensure(Array.isArray(value), 'record');
      return value;
    },
    async finish() {
      ensure(offset === end && hex(second.digest()) === checksum &&
        hex(await read(end, trailer)) === checksum, 'trailing or changed data');
    },
  };
}

export type Encoder = ReturnType<typeof encoder>;
export type Decoder = Awaited<ReturnType<typeof decoder>>;
