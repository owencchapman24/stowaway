# M1b.1 | EPUB storage and validation

Rebuilt locally on `feat/m1b-epub-persistence` from [the M1a merge](https://github.com/owencchapman24/stowaway/commit/a69eaf1aec902c11e4496c1831587f190929fe73). Normal startup migrates the database. EPUB publication is an internal storage operation exercised by host tests. The app still offers the existing SpaceBattles reader and the gated M1a diagnostic. No native importer, new acquisition permission or EPUB reader route is wired in.

## Identity and migration

- The later M1b.1 brief chose one edition per exact package over the architecture report's optional UUID copies. The ID is `epub:sha256:<lowercase full-package digest>`. Each chapter adds `:spine:<zero-based ordinal>`. Repacking creates a separate edition even if title, author and prose match. A duplicate returns the first book without replacing its files, Read flags or locators. There is no cross-edition matching.
- A fresh v4 UUID owns each import attempt's private files. It never becomes the book ID. The legacy TEXT columns `thread_id` and `post_id` store opaque `sha256:<digest>` and `spine:<ordinal>` keys for EPUBs. No fake numeric IDs or network URLs are generated.
- The v7 transaction copies only the manifest leaf table, adding a required unique `chapter_id`. It preserves the actual chapter ID for existing bodies and retained shells. Only pending legacy entries derive an ID from the story and post. They can exist before a chapter, so there is no direct foreign key from this column to a body. Current-only ordering and read-state constraints survive. Parent tables, HTML, images, assets, saved passages, settings and update timestamps stay in place. A copy, constraint, foreign-key or commit failure rolls back the migration.
- `local_imports` records the original, metadata, OPF path, import time and recipe. `local_import_entries` records the unique resource path, raw resource digest, OPF item ID and reading role. The shared chapter, image and reading tables hold published content and progress. S2A requests v1 explicitly. Existing management accepts only v6/v7 and checks the stored SpaceBattles identity.

## Import boundary

`createEpubStorage(db, open)` receives the same SQLite object as the main repository and a read-only file opener. Both repositories share one serialized writer per database object. The opener must resolve generated names under a private document root and keep verified files immutable. Archive paths never reach it. The caller supplies trusted processor output, never raw HTML from a selected file. Digests detect inconsistency and do not authenticate content.

1. A later native adapter will copy the untrusted selection into `epub/<attempt UUID>/original.epub` and hash it. `begin` records the attempt, byte count and digest. `stageChapter` stores each canonical chapter in sequence in private SQLite rows, including a payload digest. Accepted image files use `epub/<attempt UUID>/<digest>.<format>`. Omitted placements have a reason and no file.
2. Call `completeValidation` only after the processor has accepted the entire original. It checks the final fingerprint, metadata, ordered spine, resource uniqueness, content, mappings and budgets. A digest binds that result to the attempt and ordered chapter payloads. `inspect` reports private status. `abandon` removes staging rows without touching published content or deleting files.
3. `publish` reopens the original, hashes it in bounded reads, revalidates persisted chapters one at a time, and checks length, raster format, dimensions and digest for each distinct image. The book, manifest, chapters, images and sidecars commit together with staging removal. A failed verification or cancellation before commit publishes nothing. Rollback retains the attempt for inspection or explicit abandonment. Duplicate attempts still require validation. The caller must check `getPublishedBook` and `inspect` after uncertain driver errors before cleaning any files.
4. The visible Library, Contents, Continue Reading and reader body queries still select existing sources. An internal published record is available through `getPublishedBook`. No production code calls this new API yet.

## Review and regression coverage

The October reviewer reproduced an image assigned to ordinary prose at `block-0001` when the placeholder was `block-0002`. Both staging and publication now require unique block membership and a match in the existing `placeholderBlocks(html)` map. Tests run the real M1a processor on synthetic EPUB bytes, use actual files and SQLite, mutate the persisted mapping, and check rollback before any visible book. They cover valid and missing targets, failed and successful duplicates with saved state, shared images, omitted placements and concurrent attempts.

A second review identified an ownership race, link-map consistency and cancellation latency. Known chapter IDs reserve their story synchronously. The transaction verifies the actual owner before writing. Opaque historical IDs use a stored lookup. Validated links must match the escaped canonical anchor. Image reads and placement writes check cancellation. Focused independent code review passed after these fixes.

## Files and verification

- `src/domain/epub.ts` contains edition, chapter, attempt and result contracts.
- `src/storage/{migrations,database,management,repository}.ts` contain schema and legacy compatibility changes. `src/storage/{epub,epub-validation}.ts` implement staging, validation and publication.
- `tests/epub-identity.test.ts` and `tests/integration/epub-{migration,persistence}.test.ts` cover the new contracts. The I0, I2, I3 and I4 integration suites retain historical migration assertions and exercise the current schema. `AGENTS.md` records the new scope.
- The October lockfile failed Expo compatibility and one of 21 Doctor checks. `package.json` and `package-lock.json` apply the seven recommended SDK 57 patch updates and their resolved dependencies for Expo, Asset, Constants, Linking, Router, Splash Screen and SQLite. The pinned XML correction, M1a implementation, thresholds, production sanitizer and acquisition rules remain unchanged. The README points to this record.

### Automated evidence

Windows host with Node 22.23.3, npm 10.9.9 and a fresh `npm.cmd ci`. All fixture-based checks ran without live fiction-site requests. Counts overlap across commands.

| Check | Result |
| --- | --- |
| Focused identity, migration, persistence, management and S2A suites | 142/142 in 5 suites |
| `npm.cmd run check` | TypeScript, ESLint, 64/64 acquisition checks and 1,215/1,215 Jest tests in 48 suites |
| `npm.cmd run test:epub` | 330/330 in 15 suites |
| `npm.cmd run test:epub-remediation` | 89/89 in 7 suites |
| `npx.cmd expo install --check` and `npx.cmd expo-doctor` | Up to date and 21/21 after the patch updates |
| Fresh iOS JavaScript exports | Both public with diagnostics disabled and internal-personal with diagnostics enabled passed |
| `git diff --check` | Passed |

The October reviewer saw one host stall of 1,982.6 ms, mostly during cleanup, followed by a passing 71.3 ms run. The direct host command measures the existing M1a processor and cleanup. It does not time the new SQLite publication work. The stall and cancellation thresholds remain 250 ms and 1,000 ms respectively.

Three serial runs of `npm.cmd run epub:host-report` followed the tests and exports. All passed without reproducing the earlier stall. Its original cause remains unknown.

| Run | Cases passed | Longest stall | Worst cancellation | Critical / cleanup failures |
| --- | --- | --- | --- | --- |
| 1 | 64/64 | 38.31 ms | 0.97 ms | 0 / 0 |
| 2 | 64/64 | 99.42 ms | 10.93 ms | 0 / 0 |
| 3 | 64/64 | 55.27 ms | 2.39 ms | 0 / 0 |

The 49 diagnostic notes in each run describe 45 expected validation rejections and 4 intentional cancellations. No case was skipped. Local copies are under `dist/m1a-reports/M1b1-host-{1,2,3}.json` and excluded from source control.

## Remaining work

**M1b.2** will own Files selection and the durable copy, size/storage checks, chunked hashing, retained bytes for accepted images, failure cleanup, cancellation and restart recovery. Extend the synchronous M1a callback with an awaited sink so the processor waits for each chapter write. Supply OPF and resource identity, raw resource hashes and actual image bytes. Do not collect an entire book in memory or publish before final validation. Exercise late failures, duplicate races, interrupted commits and file readback. Measure the duration of the serialized publication transaction on representative books.

**M1b.3** will adapt source registration, Library projections, Contents, Continue Reading, reader lookup and image loading for local files. Keep source operations distinct and design removal and repair to protect retained originals and pending attempts. **M1b.4** needs physical iPhone migration, provider, low-storage, durability, offline restart and SpaceBattles regression checks. Earlier M1a device acceptance cannot establish these results or validate the updated native patches.
