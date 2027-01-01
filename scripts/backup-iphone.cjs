/* global __dirname, __filename */
// Run the actual backup services in independent processes, including exits on
// either side of SQLite COMMIT. Never consume a personal backup or installation.
const fs = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const tempParent = fs.realpathSync(tmpdir());
const launches = { seed: 0, personal: 0, occupied: 0, stage: 70, 'before-commit': 71, 'after-commit': 72, reopen: 0, changed: 0, return: 0 };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function child(launch) {
  const scratch = fs.realpathSync(process.cwd());
  assert.equal(path.dirname(scratch), tempParent);
  assert(/^m25-[A-Za-z0-9]{6}$/.test(path.basename(scratch)));
  assert(Object.hasOwn(launches, launch));
  process.env.EXPO_PUBLIC_STOWAWAY_BUILD_AUDIENCE = 'internal-personal';
  process.env.EXPO_PUBLIC_STOWAWAY_BACKUP_DIAGNOSTIC = launch === 'seed' ? 'disabled' : 'enabled';
  globalThis.fetch = async () => { throw Error('No network in the backup test.'); };
  const ts = require('typescript');
  let modules = {};
  require.extensions['.ts'] = (mod, filename) => {
    assert(['src', 'tests'].some(dir => filename.startsWith(path.join(root, dir) + path.sep)));
    const load = mod.require.bind(mod);
    mod.require = name => Object.hasOwn(modules, name) ? modules[name] : load(name);
    mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    }).outputText, filename);
  };
  const host = require('../tests/integration/backup-iphone-host.ts').hostModules(scratch, launch);
  modules = host.modules;
  await require('../tests/integration/backup-iphone-launch.ts').launchPhoneTest(host, launch);
}

function check(transfer) {
  require('./epub-patch-parser.cjs').apply(true);
  // Keep the generated prefix short. Windows SQLite needs room for WAL sidecars.
  const scratch = fs.mkdtempSync(path.join(tempParent, 'm25-'));
  const provider = path.join(scratch, 'Files');
  const selection = path.join(provider, 'Harbor.stowaway');
  const receiver = path.join(scratch, 'r');
  const protectedFiles = new Map();
  let original;
  try {
    fs.mkdirSync(provider);
    fs.copyFileSync(path.join(root, 'assets', 'harbor.png'), path.join(provider, 'harbor.png'));
    for (const [launch, expected] of Object.entries(launches)) {
      const result = spawnSync(process.execPath, [__filename, '--launch', launch], {
        cwd: scratch, encoding: 'utf8', timeout: 60000, windowsHide: true,
      });
      if (result.error) throw result.error;
      assert.equal(result.status, expected, launch + ' failed. ' + result.stderr);
      const bytes = fs.readFileSync(selection);
      if (launch === 'seed') {
        original = bytes;
        assert.equal(digest(bytes.subarray(0, -32)), bytes.subarray(-32).toString('hex'));
        console.log('Format v1 checksum ' + bytes.subarray(-32).toString('hex'));
        // Only the transferred selection and bundled image go to the receiver.
        fs.unlinkSync(path.join(provider, 'Low-Water.epub'));
      }
      assert(bytes.equals(original), 'The selected backup changed.');
      if (launch === 'personal') {
        // Protect the synthetic personal install and independent S2A data
        // across every launch of the test environment, including crashes.
        const s2a = path.join(receiver, 'd', 'stowaway-s2a', 'database');
        fs.mkdirSync(s2a, { recursive: true });
        fs.writeFileSync(path.join(s2a, 'stowaway-s2a.db'), 'untouched', { flag: 'wx' });
        for (const name of ['SQLite', 'd']) {
          const dir = path.join(receiver, name);
          for (const entry of fs.readdirSync(dir, { recursive: true })) {
            const file = path.join(dir, entry);
            if (fs.statSync(file).isFile()) protectedFiles.set(file, digest(fs.readFileSync(file)));
          }
        }
        assert(protectedFiles.size >= 3);
      }
      if (launch !== 'return') {
        for (const [file, sum] of protectedFiles) assert.equal(digest(fs.readFileSync(file)), sum);
      }
      if (launch === 'before-commit' || launch === 'after-commit') {
        const dirs = fs.readdirSync(path.join(receiver, 'd', 'stowaway-backup-test-v1', 'stowaway-libraries-v1'));
        assert.equal(dirs.length, 1, 'Retry left an abandoned candidate behind.');
      }
      console.log(launch + ' passed');
    }
    console.log('Harbor.stowaway ' + original.length + ' bytes SHA-256 ' + digest(original));
    if (transfer) {
      const parent = path.join(root, 'dist', 'm25-iphone');
      fs.mkdirSync(parent, { recursive: true });
      const target = path.join(parent, 'Harbor.stowaway');
      if (!fs.existsSync(target)) fs.writeFileSync(target, original, { flag: 'wx' });
      assert(fs.readFileSync(target).equals(original), 'Different file already exists. Kept it intact.');
      console.log('Synthetic test Library only. Transfer ' + target);
    }
  } finally {
    assert.equal(path.dirname(scratch), tempParent);
    assert(/^m25-[A-Za-z0-9]{6}$/.test(path.basename(scratch)));
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.argv[2] === '--launch') {
  child(process.argv[3]).catch(error => { console.error(error); process.exitCode = 1; });
} else {
  check(process.argv[2] === '--transfer');
}
