import { createHash } from 'node:crypto';
import { epubEntries, makeZip, tinyPng } from '../src/epub-spike/fixtures';
import { context } from '../src/epub-spike/limits';
import { processEpubForImport } from '../src/epub-spike/package';
import { ImageRejected } from '../src/images/validate';

const bytes = makeZip(epubEntries());
function input() {
  return { size: bytes.length, read: jest.fn(async (at: number, n: number) => bytes.slice(at, at + n)), close: jest.fn() };
}
function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

test('import waits for each chapter and distinct image write before reading further', async () => {
  const source = input(), chapter = gate(), image = gate(), resumeChapter = gate(), resumeImage = gate();
  const events: string[] = [];
  const run = processEpubForImport(source, context(), {
    async chapter(c) {
      events.push(c.itemId);
      if (c.ordinal === 0) { chapter.open(); await resumeChapter.wait; }
    },
    async image(file, data) {
      events.push(file.digest);
      expect(data).toEqual(tinyPng());
      image.open(); await resumeImage.wait;
    },
  });
  const digest = createHash('sha256').update(tinyPng()).digest('hex');
  for (const [pause, resume, expected] of [[chapter, resumeChapter, ['front']], [image, resumeImage, ['front', digest]]] as const) {
    await pause.wait;
    const calls = source.read.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(source.read).toHaveBeenCalledTimes(calls);
    expect(source.close).not.toHaveBeenCalled();
    expect(events).toEqual(expected);
    resume.open();
  }
  const result = await run;
  expect(events).toEqual(['front', digest, 'main', 'end']);
  expect(result).toMatchObject({ chapterCount: 3, opfPath: 'Book/package.opf' });
  expect(result).not.toHaveProperty('chapters');
  expect(source.close).toHaveBeenCalledTimes(1);
});

test.each(['image', 'chapter', 'abort'])('a failed or cancelled %s write is terminal and closes the package', async (mode) => {
  const source = input(), controller = new AbortController();
  const chapters: number[] = [];
  await expect(processEpubForImport(source, context(controller.signal), {
    async chapter(c) {
      chapters.push(c.ordinal);
      if (mode === 'chapter') throw Error('private');
      if (mode === 'abort') controller.abort();
    },
    async image() { throw new ImageRejected('invalid-bytes'); },
  })).rejects.toMatchObject(mode === 'abort' ? { origin: 'cancelled', code: 'cancelled' } : { origin: 'unexpected', code: 'io' });
  expect(chapters).toEqual([0]);
  expect(source.close).toHaveBeenCalledTimes(1);
});
