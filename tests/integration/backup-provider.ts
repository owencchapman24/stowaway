// In-memory Expo file handles. No access to the device, a cloud provider or the host filesystem.
export const files = new Map<string, Buffer>();
export const directories = new Set<string>();
export const handles = new Set<string>();
export const Paths = {
  cache: 'file:///cache', document: 'file:///documents', availableDiskSpace: 2 ** 30,
  join: (...parts: string[]) => parts.join('/'),
  info: (uri: string) => ({ exists: directories.has(uri) || files.has(uri), isDirectory: directories.has(uri) }),
};
export const FileMode = { ReadOnly: 'r', WriteOnly: 'w', ReadWrite: 'rw' };
export const picked = 'file:///private-folder';
let restore = false;
function disposable(uri: string) {
  return uri.startsWith(Paths.cache + '/') || (restore && uri.startsWith(Paths.document + '/stowaway-libraries-v1/'));
}
export const copied = jest.fn<(void | Promise<void>), [string]>();
export function reset(options: { restore?: boolean } = {}) {
  restore = options.restore === true;
  files.clear(); directories.clear();
  directories.add(picked); directories.add(Paths.cache); directories.add(Paths.document);
  Paths.availableDiskSpace = 2 ** 30;
  copied.mockReset();
  File.pickFileAsync.mockReset();
  Directory.pickDirectoryAsync.mockReset().mockResolvedValue(new Directory(picked));
}
class Item {
  uri: string;
  constructor(...parts: (Item | string)[]) {
    this.uri = parts.map((item) => typeof item === 'string' ? item : item.uri).join('/');
  }
  get name() { return this.uri.split('/').at(-1)!; }
}
export class Directory extends Item {
  static pickDirectoryAsync = jest.fn<Promise<Directory>, []>();
  get exists() { return directories.has(this.uri); }
  create(options: { idempotent: boolean; overwrite: boolean }) {
    if (options.overwrite || files.has(this.uri) || (this.exists && !options.idempotent)) throw Error('occupied');
    directories.add(this.uri);
  }
  list() {
    const child = (p: string) => p.startsWith(this.uri + '/') && !p.slice(this.uri.length + 1).includes('/');
    return [...Array.from(directories).filter(child).map((p) => new Directory(p)),
      ...Array.from(files.keys()).filter(child).map((p) => new File(p))];
  }
  delete() {
    if (!disposable(this.uri) || this.list().length) throw Error('unsafe deletion');
    directories.delete(this.uri);
  }
}
export class File extends Item {
  static pickFileAsync = jest.fn<Promise<File>, []>();
  get exists() { return files.has(this.uri); }
  get size() { return files.get(this.uri)?.length ?? 0; }
  create(options: { overwrite: boolean }) {
    if (Paths.info(this.uri).exists || options.overwrite !== false) throw Error('collision');
    files.set(this.uri, Buffer.alloc(0));
  }
  write(value: string) { files.set(this.uri, Buffer.from(value)); }
  textSync() { return files.get(this.uri)!.toString(); }
  delete() {
    if (!disposable(this.uri) || handles.has(this.uri)) throw Error('protected');
    files.delete(this.uri);
  }
  async copy(directory: Directory, options: { overwrite: boolean }) {
    const out = new File(directory, this.name);
    if (handles.has(this.uri)) throw Error('open copy');
    out.create(options);
    files.set(out.uri, Buffer.from(files.get(this.uri)!));
    await copied(out.uri);
  }
  open(mode: string) {
    const key = this.uri;
    if (!this.exists || handles.has(key)) throw Error('unavailable');
    handles.add(key);
    return {
      offset: 0,
      get size() { return files.get(key)?.length; },
      readBytes(n: number) {
        if ((mode !== 'r' && mode !== 'rw') || n > 65536) throw Error('read');
        return files.get(key)!.subarray(this.offset, this.offset += n);
      },
      writeBytes(bytes: Uint8Array) {
        if ((mode !== 'w' && mode !== 'rw') || bytes.length > 65536) throw Error('write');
        if (mode === 'rw' && this.offset !== files.get(key)!.length) throw Error('non-append');
        files.set(key, Buffer.concat([files.get(key)!, bytes]));
        this.offset += bytes.length;
      },
      close() { if (!handles.delete(key)) throw Error('double close'); },
    };
  }
}
