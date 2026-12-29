import { escapeHtml, safeLink, SANITIZER_VERSION } from '../content/sanitize';
import { epubBookId, epubChapterId, isSha256, type EpubAttempt, type EpubChapter, type EpubImage, type EpubValidation } from '../domain/epub';
import { utf8 } from '../epub-spike/bytes';
import { hashImage, hashText } from '../epub-spike/hash';
import { checkAbort, context, LIMITS, type Context } from '../epub-spike/limits';
import { archivePath } from '../epub-spike/paths';
import { packageHash, type Seekable } from '../epub-spike/zip';
import { placeholderBlocks } from '../images/slots';
import { SOURCE_IMAGE_LIMITS, validateSourceImage } from '../images/validate';

export function requireValid(ok: unknown, field: string): asserts ok {
  if (!ok) throw new Error(`Invalid EPUB ${field}.`);
}
const positive = (n: number, max: number) => Number.isSafeInteger(n) && n > 0 && n <= max;
const text = (s: string, max: number) => typeof s === 'string' && s.length <= max && !s.includes('\0');
const required = (s: string, max: number) => text(s, max) && !!s.trim();
const member = (s: string) => required(s, LIMITS.path) && !s.endsWith('/') && archivePath(s) === s;
function fields(value: object, keys: string[]) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(value, k));
}

export function isAttemptId(id: string) {
  return typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
}

export function attemptDirectory(id: string) {
  requireValid(isAttemptId(id), 'attempt ID');
  return `epub/${id}`;
}

// Only generated names reach the file adapter. ZIP paths are provenance, never disk paths.
export function originalPath(id: string) { return `${attemptDirectory(id)}/original.epub`; }
export function imagePath(id: string, image: EpubImage) {
  requireValid(isSha256(image.digest) && ['png', 'jpeg', 'webp'].includes(image.format), 'image key');
  return `${attemptDirectory(id)}/${image.digest}.${image.format}`;
}

export function validateAttempt(a: EpubAttempt) {
  attemptDirectory(a.id);
  requireValid(isSha256(a.packageHash) && positive(a.byteLength, LIMITS.archive), 'package');
}

export function validateResult(a: EpubAttempt, result: EpubValidation) {
  requireValid(fields(result, ['packageHash', 'opfPath', 'chapterCount', 'canonicalBytes', 'metadata']) &&
    a.packageHash === result.packageHash && member(result.opfPath) && positive(result.chapterCount, LIMITS.spine) &&
    positive(result.canonicalBytes, LIMITS.canonical), 'validation result');
  const m = result.metadata;
  requireValid(fields(m, ['title', 'creators', 'language', 'identifier', 'description', 'rights']) &&
    required(m.title, 512) && required(m.language, 64) && required(m.identifier, 8192) &&
    text(m.description, 8192) && text(m.rights, 8192) && Array.isArray(m.creators) &&
    m.creators.every((name) => text(name, 512)) && utf8(JSON.stringify(m)).length <= LIMITS.metadata, 'metadata');
}

/** Trusted processor output only. Check integrity and associations at write AND on persisted readback. */
export async function validateChapter(a: EpubAttempt, c: EpubChapter, ctx: Context) {
  requireValid(fields(c, ['ordinal', 'title', 'resourcePath', 'resourceHash', 'itemId', 'role', 'html',
    'blockIds', 'links', 'sanitizerVersion', 'contentHash', 'images']), 'chapter fields');
  epubChapterId(epubBookId(a.packageHash), c.ordinal);
  requireValid(required(c.title, 512) && member(c.resourcePath) && isSha256(c.resourceHash) &&
    required(c.itemId, LIMITS.attribute) && (c.role === 'primary' || c.role === 'auxiliary'), 'chapter metadata');
  const { html, blockIds, links, sanitizerVersion, contentHash } = c;
  requireValid(text(html, LIMITS.canonical) && sanitizerVersion === SANITIZER_VERSION && isSha256(contentHash) &&
    Array.isArray(blockIds) && blockIds.length <= LIMITS.nodes, 'canonical content');
  const ids = Array.from(html.matchAll(/ id="(block-\d+)" data-block="true"/g), (match) => match[1]);
  requireValid(ids.length === blockIds.length && blockIds.every((id, i) =>
    id === `block-${String(i + 1).padStart(4, '0')}` && ids[i] === id), 'block IDs');
  const anchors = Array.from(html.matchAll(/<a href="([^"]+)" data-link="(link-\d+)" rel="noreferrer noopener">/g));
  requireValid(links && typeof links === 'object' && !Array.isArray(links) &&
    Object.keys(links).length === anchors.length && Object.entries(links).every(([key, url], i) =>
      key === `link-${i + 1}` && anchors[i]?.[2] === key && typeof url === 'string' &&
      safeLink(url) === url && anchors[i]?.[1] === escapeHtml(url)), 'links');
  const bytes = utf8(JSON.stringify({ html, blockIds, links, sanitizerVersion, contentHash })).length;
  requireValid(bytes <= LIMITS.canonical && await hashText(`${sanitizerVersion}\n${html}`, ctx, 'batch') === contentHash, 'canonical hash');
  requireValid(Array.isArray(c.images) && c.images.length <= blockIds.length, 'image count');
  const blocks = new Set(blockIds), placeholders = c.images.length ? placeholderBlocks(html) : null;
  let instances = 0, pixels = 0;
  for (const image of c.images) {
    // Deleting from this local set also rejects duplicate mappings.
    requireValid(blocks.delete(image.blockId) && placeholders?.has(image.blockId), 'image placeholder');
    if ('file' in image) {
      const f = image.file;
      requireValid(fields(image, ['blockId', 'file']) && fields(f, ['digest', 'format', 'byteLength', 'width', 'height']) &&
        positive(f.byteLength, SOURCE_IMAGE_LIMITS.maxBytes) && positive(f.width, SOURCE_IMAGE_LIMITS.maxDimension) &&
        positive(f.height, SOURCE_IMAGE_LIMITS.maxDimension) && f.width * f.height <= SOURCE_IMAGE_LIMITS.maxPixels, 'image descriptor');
      imagePath(a.id, f);
      instances++; pixels += f.width * f.height;
      requireValid(instances <= LIMITS.chapterImages && pixels <= LIMITS.chapterPixels, 'image budget');
    } else {
      requireValid(fields(image, ['blockId', 'reason']) && required(image.reason, 128), 'omission');
    }
  }
  return bytes;
}

/** Adapters open immutable, app-owned files below their private document root. */
export type OpenEpubFile = (relativePath: string) => Promise<Seekable>;

export async function verifyOriginal(a: EpubAttempt, open: OpenEpubFile, signal?: AbortSignal) {
  const file = await open(originalPath(a.id));
  try {
    requireValid(file.size === a.byteLength && await packageHash(file, context(signal)) === a.packageHash, 'original file');
  } finally { file.close(); }
}

export async function verifyImage(id: string, image: EpubImage, open: OpenEpubFile, ctx: Context) {
  const file = await open(imagePath(id, image));
  try {
    requireValid(file.size === image.byteLength, 'image length');
    const data = new Uint8Array(image.byteLength);
    for (let offset = 0; offset < data.length; offset += LIMITS.buffer) {
      checkAbort(ctx.signal);
      const n = Math.min(LIMITS.buffer, data.length - offset);
      const chunk = await file.read(offset, n);
      requireValid(chunk.length === n, 'image read');
      data.set(chunk, offset);
    }
    const actual = validateSourceImage(data);
    requireValid(actual.format === image.format && actual.width === image.width && actual.height === image.height &&
      await hashImage(data, ctx) === image.digest, 'image file');
  } finally { file.close(); }
}
