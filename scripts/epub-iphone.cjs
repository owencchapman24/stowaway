/* global __dirname */
// Generate an offline Files transfer kit from exactly the books used by the integration tests.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
const fixture = path.join(root, 'tests', 'fixtures', 'epub-iphone.ts');
require.extensions['.ts'] = (module, filename) => {
  if (filename !== fixture && !filename.startsWith(path.join(root, 'src', 'epub-spike') + path.sep)) {
    throw new Error('Unexpected fixture module.');
  }
  const result = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  });
  module._compile(result.outputText, filename);
};
const { lowWater, harborLog } = require(fixture);
const { makeZip } = require('../src/epub-spike/fixtures.ts');
const books = [
  { name: 'Low-Water.epub', bytes: lowWater() },
  { name: 'Low-Water-Repack.epub', bytes: lowWater(true) },
  { name: 'Harbor-Log.epub', bytes: harborLog() },
];
const manifest = books.map(({ name, bytes }) => {
  const hash = createHash('sha256').update(bytes).digest('hex');
  return { name, sha256: hash, edition: hash.slice(0, 8).toUpperCase(), bytes: bytes.length };
});
const [original, repack, log] = manifest.map((book) => book.edition);
const card = `Stowaway M1b.4 • Keep your installed app and its data
Before updating, note one saved SpaceBattles passage, image, Read mark and text size. Install over the existing app. Verify these after updating.

1. In Files, unzip the kit and keep a copy On My iPhone. Open Stowaway → Library → ＋ Add → Import EPUB from Files. Dismiss once and retry. Use this route to save books.

2. Low-Water.epub • ${original}
Check the harbor in The Spare Key and the supplement From the Tide Book. In Under the Pier, stop at “The lost property office”. Resize the text and return to Contents. Mark the first section Read and the supplement Unread.

3. Reimport those exact bytes from iCloud Drive if available. Expect one edition with its progress. Add Low-Water-Repack.epub • ${repack} separately. Expect two editions.

4. In ${original}, open Contents → … to repair images. Cancel Remove Reading Copy once, then confirm. Select Original File must reject ${repack}. Select ${original} to restore. Remove the copy once more and Restore Reading Copy offline. Preserve marks, passage and images.

5. With ${original} last read, force-quit. Enable Airplane Mode and turn off Wi-Fi. Launch from the Home Screen. Check Continue Reading, pictures and marks. Change a mark and passage offline. Force-quit and reopen again. Verify both changes and the old story.

6. Harbor-Log.epub • ${log}
Cancel during “Checked … sections”. Retry and force-quit during that phase. Reopen and check for no partial book. Under ＋ Add run Clean Up Unfinished Imports twice. Record both messages. Finish importing all 300 watches once.

7. Only on disposable repack ${repack}, try cancelling each Remove Book prompt, then confirm both. Check ${original}, the old story and Files are intact.

Separate check in Library → EPUB feasibility diagnostic → Run Extended Suite. Keep the app in front. Save the result with Export JSON Report. The diagnostic does not add books to the Library.

Record any failure by step and edition. Do not send personal prose or file paths. Do not fill the phone to test low space.
`;
const directory = path.join(root, 'dist', 'm1b4-iphone');
fs.mkdirSync(directory, { recursive: true });
for (const book of books) fs.writeFileSync(path.join(directory, book.name), book.bytes);
fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
fs.writeFileSync(path.join(directory, 'Stowaway-M1b4.zip'), makeZip([{ name: 'Start Here.txt', text: card }, ...books]));
for (const { name, edition, bytes } of manifest) console.log(`${name}  Edition ${edition}  ${bytes} bytes`);
console.log('Transfer dist/m1b4-iphone/Stowaway-M1b4.zip to Files on the iPhone.');
