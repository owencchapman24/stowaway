# M1b.2 | Files import and recovery

The internal service builds on [M1b.1 storage](M1b_EPUB_Integration.md), merged in [PR #18](https://github.com/owencchapman24/stowaway/pull/18) at `dc44f7e`. There is no schema, dependency, source registration or screen change. The Library still shows its existing sources. The separately gated M1a diagnostic never saves a selected book.

## Service contract

- `await nativeEpubImporter()` in `src/importing/epub-native.ts` requires the internal-personal audience. It shares the normal `stowaway-s0.db` connection and write queue with the Library through `openNativeLibrary()`. Only the repository and image warning reach the UI. The native importer cannot be pointed at S2A or another database to decide which files to delete.
- `selectAndImport(signal?)` deliberately opens one Files picker. Concurrent selection on that service returns `busy`. Cancellation while the system picker is open takes effect when it returns. The SDK 57 positional picker overload preserves the distinction between user dismissal and provider failure. Recheck that behavior when upgrading Expo. Never log the file name, path, raw provider error or book content.
- `published` and `duplicate` include the edition ID. Exact package bytes determine identity. A second copy cannot replace the winner’s files or reading state. `failed` reports a bounded reason. `cancelled` covers dismissal and abort before the final commit guard. A confirmed commit still wins if the signal changes afterward. `uncertain` means publication could not be confirmed or ruled out. Preserve the files and recheck with a healthy database. `cleanupPending` signals a need for explicit recovery.
- `recover()` discards interrupted private attempts and owned, unreferenced copies. It returns the number removed and whether cleanup is still pending. Neither selection nor recovery runs automatically at startup. M1b.3 will provide entry points through source operations.

## What gets saved

1. Check free space before opening Files, after selection and during import. Reject invalid sizes, empty files and archives over 100 MiB. Keep a 512 MiB free-space reserve and account for the original copy, individual image writes and simultaneous canonical rows at publication. The estimate cannot guarantee room for every SQLite journal or concurrent system write. On iOS, the picker creates a temporary copy before JavaScript can check its size.
2. Reserve a v4 UUID before asynchronous allocation. Create a private directory under `Paths.document/epub/<uuid>/` without overwriting any entry. Write a versioned ownership marker, then stream `original.epub` in chunks of at most 64 KiB while computing SHA-256. Close the provider handle without deleting or modifying its file. Reopen the retained original and confirm length and digest before starting a database attempt.
3. `processEpubForImport` shares M1a parsing, image validation, canonicalization and limits. It awaits image and chapter writes without collecting every chapter in memory. Each spine entry carries its actual OPF item ID, normalized resource path, SHA-256 of the decompressed source bytes, ordinal and reading role. The separate canonical content hash covers the sanitizer version and HTML.
4. Each distinct validated raster is written once under its digest and detected format. The per-chapter pixel limit may omit a placement. Keep provisional images through the last chapter, then remove any that no placement used. A write failure aborts import. ZIP paths never become filesystem destinations.
5. Seal the complete ordered staging rows. Publication rechecks package bytes, chapter hashes, image placeholders and raster files before the serialized SQLite transaction commits. A driver failure after COMMIT triggers readback of both the book and attempt. A thrown close error alone cannot prove rollback.

## Cleanup and restart

The importer holds the UUID through cleanup. Recovery skips active attempts and published packages. It verifies ownership even for copies interrupted before the first SQLite write. A serialized transaction rechecks package IDs and references in imports, chapter images and assets before clearing private rows. File removal follows a successful commit.

Cleanup checks every name and file type before deleting payloads. It yields between bounded operations, removes the marker last and requires an empty directory before removal. Unknown entries, missing proof of ownership and unresolved references are preserved. A crash before the marker completes can leave an unmarked directory that recovery deliberately leaves alone. These protections assume a private app document root and one active JS runtime. There is no secure erasure or coordination among independent processes.

## Host verification

The new suites cover EPUB 2 and 3, real temporary files and SQLite, provider failure, cancellation, write ordering, duplicate races, readback errors, rollback, recovery after reopening, and mocked native picker and file handles. All fixtures are synthetic.

To repeat the publication measurements on Windows, run the following in PowerShell.

```powershell
$env:STOWAWAY_EPUB_TIMING = '1'
npm.cmd test -- --runTestsByPath tests/integration/epub-import.test.ts -t 'publishes a'
Remove-Item Env:STOWAWAY_EPUB_TIMING
```

The measurement spans entry to and return from the exclusive publication transaction, including readback, validation, the foreign-key guard and COMMIT. It excludes queue wait, selection, parsing and staging. The 40-chapter case adds 37 chapters of 120 synthetic paragraphs each and reuses one image.

| Synthetic book | Original timing | After sharing the yield schedule across rows |
| --- | ---: | ---: |
| 3 chapters | 69 ms | 16 ms |
| 40 chapters | 1,203 ms | 105 ms |

These are individual Windows host samples using Node 22.23.3. The storage walk checks cancellation on each chunk and at hash completion, yielding on the existing elapsed-time schedule. It avoids forcing a separate timer per short field. The M1a processor retains its original forced yields. Publication time measures writer occupancy and does not measure UI stalls.

## Local verification results

| Check | Result |
| --- | --- |
| `npm.cmd run check` | Pinned parser, typecheck, lint, 67 boundary cases and 1,268 tests in 51 suites passed |
| `npm.cmd run test:epub` | 383 tests passed in 18 suites |
| `npm.cmd run test:epub-remediation` | 89 tests passed in 7 suites |
| Expo compatibility and Doctor | Dependencies current for SDK 57, 21/21 checks passed |
| Clean iOS bundle exports | Public with diagnostics disabled and internal-personal with diagnostics enabled both passed |
| Independent diff and security review | Passed after binding native recovery to the shared database and adding yields during bulk cleanup |

The EPUB and remediation totals are subsets of the full suite. Three serial `npm.cmd run epub:host-report` runs followed the tests and exports. The unchanged M1a gates allow up to 250 ms for processing stalls and 1,000 ms for cancellation.

| Run | Passed | Longest stall | Worst cancellation | Critical or cleanup failures |
| --- | ---: | ---: | ---: | ---: |
| 1 | 64/64 | 21.16 ms | 0.60 ms | 0 |
| 2 | 64/64 | 24.82 ms | 0.83 ms | 0 |
| 3 | 64/64 | 28.36 ms | 0.50 ms | 0 |

Each report contains 45 expected validation rejections and four intentional cancellations. No case was skipped. The earlier intermittent stall did not recur. Its cause is still unknown. The local reports are saved under `dist/m1a-reports/M1b2-host-{1,2,3}.json` and excluded from source control.

## Next verification

[M1b.3](M1b3_EPUB_Library.md) covers source registration and operations, Library, Contents, Continue Reading, reader and image lookup, repair and removal. M1b.4 needs a physical iPhone for provider behavior, low space, large imports and cleanup responsiveness, forced termination, persistent offline reading and existing SpaceBattles regressions. Expo exports and mocked native tests cannot establish that evidence.
