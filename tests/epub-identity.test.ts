import { epubBookId, epubChapterId } from '../src/domain/epub';
import { chapterId, storyId } from '../src/domain/identity';
import { imagePath, originalPath } from '../src/storage/epub-validation';

const digest = '0123456789abcdef'.repeat(4);
const book = epubBookId(digest);

test('exact editions and zero-based ordered chapters have stable identities distinct from posts', () => {
  expect(book).toBe(`epub:sha256:${digest}`);
  expect(epubBookId(digest)).toBe(book);
  expect(epubChapterId(book, 0)).toBe(`${book}:spine:0`);
  expect(epubChapterId(book, 1999)).not.toBe(epubChapterId(book, 1));
  expect(epubChapterId(epubBookId('b'.repeat(64)), 0)).not.toBe(epubChapterId(book, 0));
  expect(chapterId(storyId('spacebattles', '042'), '003')).toBe('spacebattles:thread:42:post:3');
});
test.each(['', 'abc', digest.slice(1), digest + '0', digest.toUpperCase(), 'x'.repeat(64), digest + '\n', ' ' + digest, book])(
  'invalid digest %p', (value) => expect(() => epubBookId(value)).toThrow());
test.each(['', 'spacebattles:thread:42', digest, book + ':spine:0', book + '\n', book.toUpperCase()])(
  'invalid book %p', (value) => expect(() => epubChapterId(value, 0)).toThrow());
test.each([-1, 0.5, 2000, Infinity, NaN, Number.MAX_SAFE_INTEGER])(
  'invalid ordinal %p', (ordinal) => expect(() => epubChapterId(book, ordinal)).toThrow());
test.each(['a', 'assets/abc', '../other', '1'.repeat(36), 'a/b', '11111111-1111-4111-8111-111111111111\n'])(
  'no arbitrary file roots %p', (id) => expect(() => originalPath(id)).toThrow());
test('image keys require a digest and a raster extension', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  expect(() => imagePath(id, { digest: '../', format: 'png', width: 1, height: 1, byteLength: 1 })).toThrow();
});
