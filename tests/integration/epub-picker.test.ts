import { createHash, randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Directory, File, Paths } from 'expo-file-system';
import { openDatabaseAsync } from 'expo-sqlite';
import { digestStringAsync } from 'expo-crypto';
import * as audience from '../../src/config/build-audience';
import { epubEntries, makeZip } from '../../src/epub-spike/fixtures';
import { LIMITS } from '../../src/epub-spike/limits';
import { nativeEpubImporter } from '../../src/importing/epub-native';
import { openStorage } from '../../src/storage/native';
import { hostSqlite } from './host-sqlite';

jest.mock('../../src/config/build-audience', () => ({ __esModule: true, BUILD_AUDIENCE: 'internal-personal' }));
jest.mock('expo-crypto', () => ({ randomUUID: () => '55555555-5555-4555-8555-555555555555',
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' }, digestStringAsync: jest.fn() }));
jest.mock('expo-sqlite', () => ({ openDatabaseAsync: jest.fn() }));
jest.mock('../../src/storage/files', () => ({ stageBundledImage: async () => ({ relativePath: 'fixture.png', byteLength: 10 }) }));
jest.mock('expo-file-system', () => ({
  File: jest.fn(), Directory: jest.fn(), FileMode: { ReadOnly: 'r', WriteOnly: 'w' },
  Paths: { document: 'file:///documents', join: (...parts: string[]) => parts.join('/'), info: jest.fn(() => ({ exists: false })), availableDiskSpace: 2 ** 30 },
}));

const picker = jest.fn(), bytes = makeZip(epubEntries());
Object.assign(File, { pickFileAsync: picker });
const provider = () => {
  const handle = { size: bytes.length, offset: 0, readBytes(n: number) { return bytes.slice(this.offset, this.offset + n); }, close: jest.fn() };
  return { handle, file: { size: bytes.length, open: jest.fn(() => handle), delete: jest.fn() } };
};
let host: ReturnType<typeof hostSqlite>, dbPath: string;
beforeAll(() => {
  dbPath = join(tmpdir(), 'stowaway-picker-' + randomUUID() + '.db');
  host = hostSqlite(dbPath);
  jest.mocked(openDatabaseAsync).mockResolvedValue(host.db as Awaited<ReturnType<typeof openDatabaseAsync>>);
  jest.mocked(digestStringAsync).mockImplementation(async (_, text) => createHash('sha256').update(text).digest('hex'));
});
beforeEach(() => {
  picker.mockReset();
  Object.assign(audience, { BUILD_AUDIENCE: 'internal-personal' });
});
afterAll(() => { host.close(); unlinkSync(dbPath); });

test('only the normal Library database owns the document root and the UI never receives a raw handle', async () => {
  Object.assign(audience, { BUILD_AUDIENCE: 'public' });
  await expect(nativeEpubImporter()).rejects.toThrow('unavailable');
  expect(openDatabaseAsync).not.toHaveBeenCalled();
  Object.assign(audience, { BUILD_AUDIENCE: 'internal-personal' });
  const [ui, service] = await Promise.all([openStorage(), nativeEpubImporter()]);
  expect(await nativeEpubImporter()).toBe(service);
  expect(openDatabaseAsync).toHaveBeenCalledTimes(1);
  expect(openDatabaseAsync).toHaveBeenCalledWith('stowaway-s0.db');
  expect(Object.keys(ui).sort()).toEqual(['imageWarning', 'repository']);
  expect(picker).not.toHaveBeenCalled();
  expect(Directory).not.toHaveBeenCalled();
});

test('the picker requires internal audience before opening and after selection', async () => {
  const service = await nativeEpubImporter();
  Object.assign(audience, { BUILD_AUDIENCE: 'public' });
  expect((await service.selectAndImport()).status).toBe('failed');
  expect(picker).not.toHaveBeenCalled();
  Object.assign(audience, { BUILD_AUDIENCE: 'internal-personal' });
  const { file } = provider();
  picker.mockImplementationOnce(async () => {
    Object.assign(audience, { BUILD_AUDIENCE: 'public' });
    return file;
  });
  expect((await service.selectAndImport()).status).toBe('failed');
  expect(file.open).not.toHaveBeenCalled();
  expect(file.delete).not.toHaveBeenCalled();
});

test('picker cancellation is distinct from a provider failure or an invalid selection', async () => {
  const service = await nativeEpubImporter();
  picker.mockRejectedValueOnce({ code: 'ERR_FILE_PICKING_CANCELLED' })
    .mockRejectedValueOnce({ code: 'ERR_PROVIDER_FAILURE', message: 'private' })
    .mockResolvedValueOnce([]).mockResolvedValueOnce({ size: LIMITS.archive + 1 });
  expect((await service.selectAndImport()).status).toBe('cancelled');
  for (const reason of ['io', 'io', 'size']) {
    expect(await service.selectAndImport()).toEqual({ status: 'failed', reason, cleanupPending: false });
  }
  expect(picker).toHaveBeenCalledWith(undefined, 'application/epub+zip');
  expect(Directory).not.toHaveBeenCalled();
});

test('a changed read handle is closed without creating or deleting any file', async () => {
  const { file, handle } = provider();
  handle.size--;
  picker.mockResolvedValueOnce(file);
  const service = await nativeEpubImporter();
  expect(await service.selectAndImport()).toMatchObject({ status: 'failed', reason: 'io' });
  expect(handle.close).toHaveBeenCalledTimes(1);
  expect(file.delete).not.toHaveBeenCalled();
  expect(Directory).not.toHaveBeenCalled();
});

test('native adapter writes only generated document files and reopens them read-only for publication', async () => {
  const { file, handle } = provider();
  picker.mockResolvedValueOnce(file);
  const contents = new Map<string, Uint8Array>(), dirs = new Set<string>();
  const root = 'file:///documents/epub', folder = root + '/55555555-5555-4555-8555-555555555555';
  let opens = 0;
  jest.mocked(Paths.info).mockImplementation((path) => ({ exists: dirs.has(path) || contents.has(path), isDirectory: dirs.has(path) }));
  jest.mocked(Directory).mockImplementation((uri) => ({
    create(options: { idempotent: boolean; overwrite?: boolean }) {
      if (uri === folder) expect(options).toEqual({ idempotent: false, overwrite: false });
      dirs.add(String(uri));
    },
  }) as unknown as Directory);
  jest.mocked(File).mockImplementation((uri) => {
    const path = String(uri);
    return {
      get size() { return contents.get(path)?.length; },
      create(options: { overwrite: boolean }) {
        expect(options.overwrite).toBe(false);
        expect(contents.has(path)).toBe(false);
        contents.set(path, new Uint8Array());
      },
      open(mode: string) {
        opens++;
        return {
          get size() { return contents.get(path)?.length; }, offset: 0,
          readBytes(n: number) {
            expect(mode).toBe('r');
            return contents.get(path)!.slice(this.offset, this.offset + n);
          },
          writeBytes(data: Uint8Array) {
            expect(mode).toBe('w');
            contents.set(path, Uint8Array.from([...contents.get(path)!, ...data]));
          },
          close() { opens--; },
        };
      },
    } as unknown as File;
  });
  const service = await nativeEpubImporter();
  expect(await service.selectAndImport()).toMatchObject({ status: 'published', cleanupPending: false });
  expect(await host.db.getAllAsync('SELECT story_id FROM local_imports')).toHaveLength(1);
  expect(dirs).toEqual(new Set([root, folder]));
  expect(contents.size).toBe(3);
  expect(contents.get(folder + '/original.epub')).toEqual(bytes);
  expect([...contents.keys()].every((key) => key.startsWith(folder + '/'))).toBe(true);
  expect(file.open).toHaveBeenCalledWith('r');
  expect(handle.close).toHaveBeenCalledTimes(1);
  expect(file.delete).not.toHaveBeenCalled();
  expect(opens).toBe(0);
});
