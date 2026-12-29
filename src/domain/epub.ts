import type { Chapter } from './types';

export function isEpubBook(id: unknown): id is string {
  return typeof id === 'string' && /^epub:sha256:[0-9a-f]{64}$/.test(id);
}

/** A compact visual distinction between repacks. Never used as a database key. */
export function editionLabel(id: string) {
  return isEpubBook(id) ? 'Edition ' + id.slice('epub:sha256:'.length, 'epub:sha256:'.length + 8).toUpperCase() : '';
}

export function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

/** Identity of an exact edition, independent of file location and declared metadata. */
export function epubBookId(digest: string) {
  if (!isSha256(digest)) throw new Error('Invalid EPUB package digest.');
  return `epub:sha256:${digest}`;
}

export function epubChapterId(book: string, ordinal: number) {
  if (!isEpubBook(book) ||
      !Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal >= 2000) throw new Error('Invalid EPUB chapter identity.');
  return `${book}:spine:${ordinal}`;
}

export interface EpubAttempt {
  /** A fresh UUID for the private, immutable copy, separate from edition identity. */
  id: string;
  packageHash: string;
  byteLength: number;
}

export interface EpubValidation {
  packageHash: string;
  opfPath: string;
  chapterCount: number;
  canonicalBytes: number;
  metadata: {
    title: string; creators: string[]; language: string; identifier: string; description: string; rights: string;
  };
}

export interface EpubImage {
  digest: string; format: 'png' | 'jpeg' | 'webp';
  byteLength: number; width: number; height: number;
}

export interface EpubChapter extends Pick<Chapter, 'html' | 'blockIds' | 'links' | 'sanitizerVersion' | 'contentHash' | 'title'> {
  ordinal: number;
  resourcePath: string;
  resourceHash: string;
  itemId: string;
  role: 'primary' | 'auxiliary';
  images: ({ blockId: string } & ({ file: EpubImage } | { reason: string }))[];
}
