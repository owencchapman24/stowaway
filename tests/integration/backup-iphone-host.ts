// A fresh Node process plays one launch. Only the Expo boundary is simulated.
// Every SQLite database, file handle, directory and sidecar lives on disk.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hostSqlite } from './host-sqlite';

export function hostModules(root: string, launch: string) {
  const home = join(root, launch === 'seed' ? 's' : launch === 'occupied' ? 'f' : 'r');
  const provider = join(root, 'Files');
  const testing = !['seed', 'personal', 'return'].includes(launch);
  const uri = (path: string) => pathToFileURL(path).href;
  const mkdir = (name: string) => {
    const path = join(home, name);
    fs.mkdirSync(path, { recursive: true });
    return uri(path);
  };
  const sqlite = mkdir('SQLite');
  let selection = 'Harbor.stowaway';
  let switching = false;
  let serial = 0;
  class Item {
    readonly path: string;
    constructor(base: string | Item, name = '') {
      this.path = resolve(typeof base === 'string' ? fileURLToPath(base) : base.path, name);
      assert(this.path.startsWith(home + sep) || this.path === provider || this.path.startsWith(provider + sep));
    }
    get uri() { return uri(this.path); }
    get name() { return basename(this.path); }
    privatePath() { assert(this.path.startsWith(home + sep)); return this.path; }
  }
  const handles = new Set<number>();
  class File extends Item {
    get exists() { return !!fs.statSync(this.path, { throwIfNoEntry: false })?.isFile(); }
    static async pickFileAsync() { return new File(uri(provider), selection); }
    get size() { return fs.statSync(this.path).size; }
    create() {
      // Render pages and the bundled image can use overwrite inside fresh app storage.
      fs.writeFileSync(this.privatePath(), '', { flag: 'wx' });
    }
    write(value: string | Uint8Array) { fs.writeFileSync(this.privatePath(), value, { flag: 'r+' }); }
    textSync() { return fs.readFileSync(this.path, 'utf8'); }
    async bytes() { return new Uint8Array(fs.readFileSync(this.path)); }
    delete() { fs.unlinkSync(this.privatePath()); }
    async copy(folder: Directory, options: { overwrite: boolean }) {
      assert.equal(options.overwrite, false);
      assert.equal(folder.path, provider);
      fs.copyFileSync(this.privatePath(), join(provider, this.name), fs.constants.COPYFILE_EXCL);
    }
    open(mode: string) {
      const fd = fs.openSync(mode === 'r' ? this.path : this.privatePath(), mode === 'r' ? 'r' : 'r+');
      handles.add(fd);
      return {
        offset: 0,
        get size() { return fs.fstatSync(fd).size; },
        readBytes(n: number) {
          assert(mode !== 'w' && n <= 65536);
          const chunk = new Uint8Array(n);
          assert.equal(fs.readSync(fd, chunk, 0, n, this.offset), n);
          this.offset += n;
          return chunk;
        },
        writeBytes(bytes: Uint8Array) {
          assert(mode !== 'r' && bytes.length <= 65536);
          assert.equal(fs.writeSync(fd, bytes, 0, bytes.length, this.offset), bytes.length);
          this.offset += bytes.length;
        },
        close() { assert(handles.delete(fd)); fs.closeSync(fd); },
      };
    }
  }
  class Directory extends Item {
    get exists() { return !!fs.statSync(this.path, { throwIfNoEntry: false })?.isDirectory(); }
    static async pickDirectoryAsync() { return new Directory(uri(provider)); }
    create(options: { idempotent?: boolean; overwrite?: boolean; intermediates?: boolean }) {
      assert(!options.overwrite);
      if (options.idempotent && this.exists) { assert(fs.statSync(this.path).isDirectory()); return; }
      fs.mkdirSync(this.privatePath(), { recursive: !!options.intermediates });
    }
    list() {
      return fs.readdirSync(this.path, { withFileTypes: true })
        .map(e => e.isDirectory() ? new Directory(this, e.name) : new File(this, e.name));
    }
    delete() { fs.rmdirSync(this.privatePath()); }
  }
  const Paths = {
    document: new Directory(mkdir('d')), cache: new Directory(mkdir('Cache')), availableDiskSpace: 2 ** 30,
    join: (base: string | Item, part: string) => uri(new Item(base, part).path),
    info: (value: string) => {
      const path = new Item(value).path;
      return { exists: fs.existsSync(path), isDirectory: fs.statSync(path, { throwIfNoEntry: false })?.isDirectory() };
    },
  };
  async function openDatabaseAsync(name: string, options?: { useNewConnection: boolean }, directory = sqlite) {
    const path = new File(directory, name).privatePath();
    if (testing) {
      assert(path.startsWith(join(home, 'd', 'stowaway-backup-test-v1') + sep)
        || path.startsWith(join(home, 'Cache', 'stowaway-test-previews-v1') + sep));
    } else assert.equal(path, join(home, 'SQLite', 'stowaway-s0.db'));
    const host = hostSqlite(path);
    if (name === 'test.db') {
      const transact = host.db.withExclusiveTransactionAsync;
      host.db.withExclusiveTransactionAsync = async work => {
        await transact(async tx => {
          await work(tx);
          // The real selector update and foreign-key check have run. Leave
          // SQLite and its WAL open, bypassing every app cleanup handler.
          if (switching && launch === 'before-commit') process.exit(71);
        });
        if (switching && launch === 'after-commit') process.exit(72);
      };
    }
    return Object.assign(host.db, { closeAsync: async () => host.close() });
  }
  const modules: Record<string, unknown> = {
    'react-native': { AppState: { currentState: 'active' }, Platform: { OS: 'ios' } },
    'expo-crypto': {
      randomUUID: () => launch === 'seed' ? '00000000-0000-4000-8000-' + String(++serial).padStart(12, '0') : randomUUID(),
      CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
      digestStringAsync: async (_: string, text: string) => createHash('sha256').update(text).digest('hex'),
      digest: async (_: string, bytes: Uint8Array) => createHash('sha256').update(bytes).digest(),
    },
    'expo-file-system': { Paths, Directory, File, FileMode: { ReadOnly: 'r', WriteOnly: 'w', ReadWrite: 'rw' } },
    'expo-asset': { Asset: { fromModule: () => ({ downloadAsync: async () => {}, localUri: uri(join(provider, 'harbor.png')) }) } },
    '../../assets/harbor.png': 1,
    'expo-sqlite': { openDatabaseAsync },
  };
  return { modules, Paths, provider, handles, exportRecord: join(root, 'receiver-export.txt'),
    choose(name: string) { selection = name; }, switching() { switching = true; } };
}
