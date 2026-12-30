# M2.4 | Restore the Library on iPhone

The internal personal iPhone app can replace the Library from a trusted `.stowaway` file. This milestone builds on [M2.3 preview](M2_3_iPhone_Backup_Preview.md), merged in [PR #24](https://github.com/owencchapman24/stowaway/pull/24) at `87bfe76`. The M1b.4 iPhone build predates the backup controls. Device acceptance for backup, preview and restore is outstanding.

## Using restore

**Back up the current Library first.** A restore replaces all books, downloaded content, progress, Read marks and settings. Any changes since the selected backup will disappear from the active Library. There is no Undo. A backup is unencrypted and the checksum cannot identify its creator. Choose only files you trust and keep them private.

1. At the bottom of the Library, tap **Restore Backup → Choose Backup from Files** and choose a trusted file. Keep Stowaway open.
2. Check the counts. **Keep Current Library** cancels. To continue, choose **Replace Library…** and confirm **Replace Library** in the iPhone alert.
3. Wait for **Library restored**. Check a book, its saved position and your reading preferences. The file in Files stays unchanged.

**Preview Backup** remains available to check a file independently. It cannot replace anything or authorize a future switch. Restore shows its own fresh summary and explicitly warns about a backup with no imported books or stories.

## If something goes wrong

| Situation | What happens |
| --- | --- |
| Another operation is using the Library | Finish reading or wait for the import, update or save to settle, then try again. |
| You cancel or background the app | Work stops at a safe checkpoint before the final commit. Once switching starts, wait for the result. On relaunch the app reads the saved choice. |
| The backup changes or verification fails | The original Library remains selected. Check free space and try another trusted copy. |
| Temporary preview cleanup fails | Use **Preview Backup → Clear Temporary Previews**. This only handles the preview cache. |
| Cleanup of a failed restore is incomplete | The next confirmed restore retries removal of that inactive copy. Unexpected files remain protected. |
| The switch result is uncertain | Stowaway reopens the saved selection. Check the active books and progress before making further changes. |
| The selected database, folder or ownership marker is unavailable | Startup stops and offers Retry. Keep the installation intact. The app will not silently create a replacement Library in the selected folder. |

Previous Libraries remain in private iPhone storage, including their original books and images. Each successful restore can use additional storage. Removing a book or story affects the current Library. Older copies and backups in Files can still contain it. There is no automatic deletion of previously active Libraries or guarantee of secure erasure. An interrupted setup can also leave unmarked files that the app cannot safely remove.

## What keeps the switch recoverable

**Exclusive access.** The Library’s backup controls and guarded backup service require iOS and the internal personal audience. The restore shares the backup operation lock. The snapshot reservation keeps out normal readers, acquisition, management and settings changes. A barrier drains the current serialized writer. A failed attempt resumes the original writer. A completed switch retires it, including transaction callbacks retained after the old connection closes.

**One selection.** A read-only handle stays open for the entire review. The [isolated preview](M2_3_iPhone_Backup_Preview.md) streams and checks the complete snapshot, returns counts and disposes its own cache allocation. The digest remains private. After explicit confirmation the app checks available space again and revalidates the selection. Its length and SHA-256 must match the reviewed snapshot even if a changed file has the same counts. The estimate allows twice the archive size and a 512 MiB reserve. SQLite, Files and provider overhead can still cause a storage failure.

**Fresh storage.** Each attempt uses a generated UUID under `Documents/stowaway-libraries-v1/`, containing an ownership marker, a fresh `library.db` and an independent `documents/` tree. The [M2.1 format](M2_1_Library_Backup.md) supplies logical rows and referenced bytes. Archive data never chooses a Library root, database name, SQL statement or source permission. The verifier reconstructs paths from validated references. No open SQLite file is copied. S2A stays isolated at v1.

**Reopen before switching.** The app closes the new database, opens it on a new connection and checks v7, integrity, the built-in sample against its compiled identity and chapter hashes, contiguous current entries and EPUB ownership markers. The reopened Library must regenerate the approved digest, including original EPUBs and validated images. Normal startup preparation and queries for Library, Continue Reading, reader settings and App Style must also work before activation. To bound list loads, activation budgets 8 MiB of story labels and 16 MiB of entry labels per story, including per-row allowances of 512 and 256 bytes respectively. A preview can pass for an archive that fails these additional live checks.

**Durable choice.** A local-only settings row in the original `stowaway-s0.db` holds an active ID and an optional pending ID. The original Library uses the sentinel `legacy`. The selector is excluded from export and cannot be supplied by a backup. Existing installations start with their original Library. The app records a pending target only after checking that the new database and document tree are empty.

| Stop point | Library opened on the next launch |
| --- | --- |
| Before approval or during preparation | The original active Library |
| After staging or verification, before the selector transaction commits | The original active Library, even if a pending target exists |
| After the transaction commits | The fully prepared replacement, even if the success screen never appeared |

The final transaction checks the expected prior selection and changes the active ID while clearing the pending ID. A separate read resolves even a driver rejection after commit. If that read fails, both sides stay intact and startup consults durable state again. No file move or cleanup is required to finish a successful commit. The cached database, repository, EPUB service, export, source images and reader all resolve the selected document root. The screen tree remounts with the selected preferences and app style.

**Limited cleanup.** Only an inactive, recorded pending target can be reclaimed. Cleanup requires the expected UUID and marker, validates document and SQLite names, removes individual files and checks directories for emptiness. Unknown contents, unresolved closes and unmarked targets stay protected. If a later confirmed retry cannot safely reclaim that target, it leaves it intact and proceeds with a different allocation.

## Evidence

The host tests use synthetic stories and the illustrated *Low Water* EPUB with real file-backed SQLite, simulated Expo Files and simulated native controls. They cover review and cancellation, same-length valid substitution, damaged copies and markers, interrupted preparation, rollback, commit followed by driver rejection, uncertain readback, independent reopening, repeat restores, stale writes, cleanup failures and a byte-identical re-export. UI tests exercise the native alert callbacks, backgrounding, stale confirmation, preferences, App Style and Library remounting.

### Local results

On Windows with Node 22.23.3, `npm run check` passed TypeScript, lint, 78 boundary checks and 1,403 Jest tests across 57 suites. The separate diff and security review led to fixes for handle ownership, abandoned workspaces, list metadata limits, stale file access and the wording of removal confirmations. The follow-up review found no remaining blocker.

A focused rerun exposed a five-second timeout in the first Library management test when React Native loaded its list components. The test now initializes those components in setup. The timeout and behavior assertions remain in place. All 38 management tests passed separately and all 103 tests across the six affected suites then passed together. The final TypeScript and lint runs also passed.

The Expo dependency check and all 21 Doctor checks passed. Both public and internal-personal iOS bundles exported successfully. The separate serial `npm run epub:host-report` passed all 64 cases with 45 expected validation rejections, four expected cancellations and no critical or cleanup failures. The diagnostic measures EPUB processing only. No personal Library was read or replaced and no native build was created.

## Device work still needed

Use a separately authorized internal build and a disposable synthetic Library. Verify actual Files selection and cancellation, a successful replacement and an offline cold start. Compare the saved passage, Read marks, local images and settings. Exercise interruptions during preparation and around the final switch, keeping the external backup and current installation intact. Measure free space, peak memory, responsiveness and cancellation latency. Host results cannot establish iOS process termination, power loss, provider sync or physical acceptance.
