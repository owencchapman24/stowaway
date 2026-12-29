import { HARBOR_SHA256, validatePng } from '../content/image';
import type { Chapter, Locator, Preferences } from '../domain/types';
import { readerDocument } from '../reader/template';
import { createSourceImageFiles } from '../images/files';
import { renderSourceImages } from '../images/render';
import type { ChapterImage, ImageFile } from '../images/types';
import { UUID, type LocalFiles } from './file-primitives';
import { protectRender } from './render-cleanup';
import { imagePath } from './epub-validation';
import { isEpubBook } from '../domain/epub';
import { LIMITS } from '../epub-spike/limits';
import { SOURCE_IMAGE_LIMITS, validateSourceImage } from '../images/validate';

function epubImages(files: LocalFiles, digest: (bytes: Uint8Array) => Promise<string>, chapter: Chapter) {
  let count = 0, pixels = 0;
  return { async read(file: ImageFile) {
    const path = file.relativePath;
    if (!chapter.epub || path !== imagePath(chapter.epub.packageId, file) ||
        ![file.byteLength, file.width, file.height].every((n) => Number.isSafeInteger(n) && n > 0) ||
        file.byteLength > SOURCE_IMAGE_LIMITS.maxBytes || file.width > SOURCE_IMAGE_LIMITS.maxDimension ||
        file.height > SOURCE_IMAGE_LIMITS.maxDimension || file.width * file.height > SOURCE_IMAGE_LIMITS.maxPixels ||
        ++count > LIMITS.chapterImages || (pixels += file.width * file.height) > LIMITS.chapterPixels ||
        files.isDirectory(path) || files.size(path) !== file.byteLength) throw Error('Invalid EPUB image reference.');
    const bytes = await files.read(path), image = validateSourceImage(bytes);
    if (image.byteLength !== file.byteLength || image.width !== file.width || image.height !== file.height ||
        image.format !== file.format || await digest(bytes) !== file.digest) throw Error('Invalid EPUB image.');
    return bytes;
  } };
}

export function assetPath(path: string): string {
  if (!path.startsWith('assets/') || !UUID.test(path.slice(7, -4)) || !path.endsWith('.png')) throw new Error('Invalid asset path.');
  return path;
}
export async function checkedImageBytes(bytes: Uint8Array, digest: (bytes: Uint8Array) => Promise<string>) {
  validatePng(bytes);
  if (await digest(bytes) !== HARBOR_SHA256) throw new Error('Bundled image integrity check failed.');
  return bytes;
}
export function createLocalContentFiles(files: LocalFiles, digest: (bytes: Uint8Array) => Promise<string>,
  bundled: () => Promise<Uint8Array>, uuid: () => string) {
  async function image(path: string) { return checkedImageBytes(await files.read(assetPath(path)), digest); }
  return {
    image,
    async stage(existing: string | null, onStaging?: (path: string) => void) {
      if (existing && files.exists(assetPath(existing))) {
        try { return { relativePath: existing, byteLength: (await image(existing)).length }; }
        catch { /* Retain the old file; replacement always has a new name. */ }
      }
      const bytes = await checkedImageBytes(await bundled(), digest);
      const id = uuid();
      if (!UUID.test(id)) throw new Error('Invalid image identity.');
      const path = assetPath(`assets/${id}.png`);
      if (files.exists(path)) throw new Error('Refusing to overwrite an existing image.');
      files.mkdir('assets');
      onStaging?.(path);
      files.write(path, bytes);
      return { relativePath: path, byteLength: (await image(path)).length };
    },
    async render(chapter: Chapter, locator: Locator | null, preferences: Preferences, session: string, reference: string | null,
      sourceImages: ChapterImage[] = []) {
      if (!UUID.test(session)) throw new Error('Invalid rendering directory.');
      const directory = `reader/${session}`;
      if (files.exists(directory)) throw new Error('Rendering session already exists.');
      const release = protectRender(files, directory);
      try {
        files.mkdir(directory);
        const epub = isEpubBook(chapter.storyId);
        if (reference && !epub) {
          try { files.write(`${directory}/asset-harbor.png`, await image(reference)); }
          catch { /* Canonical text remains readable; bridge supplies the image placeholder. */ }
        }
        const source = epub ? epubImages(files, digest, chapter) : createSourceImageFiles(files, digest, uuid);
        const html = await renderSourceImages(chapter, sourceImages, files, directory, source);
        files.write(`${directory}/index.html`, readerDocument({ ...chapter, html }, locator, preferences, session));
        if (epub || chapter.storyId.startsWith('spacebattles:thread:')) {
          files.write(`${directory}/owner.json`, JSON.stringify({ version: 1, storyId: chapter.storyId, chapterId: chapter.id }));
        }
        return directory;
      } finally { release(); }
    },
  };
}
