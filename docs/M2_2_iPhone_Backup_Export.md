# M2.2 | Back up the Library to Files

This change adds export to the internal personal iPhone app. It uses the [M2.1 backup format and isolated restore](M2_1_Library_Backup.md) merged in [PR #22](https://github.com/owencchapman24/stowaway/pull/22) at `635693a`. The installed M1b.4 build does not include this feature. This work has no on-device acceptance yet.

## Using the control

1. Finish reading and let any import or update finish. At the bottom of the Library, tap **Back Up Library**.
2. Review the privacy notice and choose **Create Backup**. Keep Stowaway open while it prepares the file.
3. In Files, choose a private folder. Wait for **Backup saved and verified** and check the displayed name and size.

**The file is unencrypted.** It contains the saved Library, including stories, retained original EPUBs, images, reading progress and settings. Anyone with access to the file can read it. A provider may sync the folder to other devices. The checksum detects corruption and gives no proof of authorship. Keep the previous good copy. Restoring a Library on iPhone is still future work.

Each export has a new name such as `Stowaway-2026-12-29-38b301ca.stowaway`. The date uses UTC. The suffix is random. No book title, account or device identifier is in the name.

## If the operation stops

| What happened | What to do |
| --- | --- |
| The Library is busy | Finish reading or wait for changes to settle, then retry. Export does not interrupt an existing save or acquisition. |
| There is too little free space | Free up local storage. Stowaway allows for two copies plus a 512 MiB reserve. The destination provider may have its own quota. |
| A required file is missing or damaged | Check the original EPUBs and downloaded images. Use the Library’s repair or retry actions before creating a new backup. |
| You cancel, leave the app before copying or deny access to a folder | Start again when ready. A temporary interruption while Files closes can resolve on its own. |
| The final copy cannot be confirmed | Check the named file in Files. A partial or pre-existing file may remain. Keep earlier copies and retry with a new name. |
| The app stops unexpectedly or reports a cleanup problem | **Clear Temporary Backups** retries cleanup of marked private cache files. It never deletes exports in Files. |

## Implementation and boundaries

- **Access.** The Library footer and native service require iOS and `internal-personal`. The UI imports the guarded operation from `sources/native-operations`. Existing acquisition policy remains in force. No new dependencies, native configuration, network requests or database migrations are required.
- **Consistency.** The normal reader holds a reservation until its final locator and accepted Read work have settled. The existing navigation handshake stays in place. Imports, image work, management, EPUB picking and recovery, and normal settings writes exclude snapshot preparation. A busy attempt returns for explicit retry. Existing writes drain through the shared SQLite queue. No open database file is copied.
- **Space.** A first pass counts the exact serialized v1 frames, trailer and deduplicated payload sizes. The same reservation covers measurement and capture. It includes no reader pages or unfinished imports. Archive and per-record limits come from M2.1. Stowaway checks available space again before copying.
- **Preparation.** The app streams to a new, marked cache directory. After the file closes it releases the Library, verifies the length and SHA-256 against the original export, then opens the [Expo Files folder picker](https://docs.expo.dev/versions/latest/sdk/filesystem/#pickdirectoryasyncinitialuri). Changes made during folder selection belong to the next backup.
- **Publication.** The picker can briefly make iOS inactive. On return, Stowaway allows up to three seconds for the app to become active, honors cancellation and checks the temporary bytes again. It copies with overwrite disabled. Once copying begins, Stowaway waits for completion and reads back the new file before reporting success. This verifies the locally accessible bytes. Remote sync and recovery on another phone remain unverified.
- **Cleanup.** A second export or manual cleanup cannot race a running export. Stowaway retries interrupted cleanup only on explicit export or cleanup. It checks the private directory name and ownership marker and removes only the expected archive, marker and empty directory. It leaves unrecognized files alone. An interrupted copy at the provider is outside this cleanup. There is no secure erasure guarantee.

## Verification

The automated checks use synthetic data. `tests/integration/library-backup.test.ts` writes a real file, changes the original Library during folder selection and restores the saved snapshot to a separate SQLite database. `tests/integration/backup-files.test.ts` runs the Expo adapter against simulated Files and a real SQLite database, including the illustrated *Low Water* EPUB after removing the provider selection. Other cases cover transient inactivity, cancellation, free space, collisions, corruption, failed copies and cleanup. The UI and reader tests cover privacy, busy states, duplicate taps, delayed saves, backgrounding and recovery messages.

### Local results

On Windows with Node 22.23.3, `npm run check` passed type checking, lint, 70 boundary checks and 1,340 Jest tests across 55 suites. The first full pass timed out during the new reader test’s cold render. The rerun separates initial render setup from save settlement and exercises both completion orders. Existing assertions and performance gates are unchanged.

The independent review identified empty ZIP extra fields and a possible transition through inactive state after the folder picker. Both have fixes and regression coverage. The 21 simulated Files cases include importing *Low Water*, removing the selected file, exporting the retained copy and confirming that the original and raster bytes survived.

The separate `npm run epub:host-report` passed all 64 cases with 45 expected validation rejections, four expected cancellations and no critical or cleanup failures. Its measurements apply to EPUB processing only. The Expo dependency check, 21 Expo Doctor checks, and both public and internal-personal iOS bundle exports passed. No native build or personal backup was created.

## Device work still needed

A future internal build should use synthetic data to check the actual Files picker, cancel and retry, and verify a saved archive after a cold start. Measure time, space, memory and responsiveness with larger Libraries. A verified export alone cannot establish safe live restore. Keep preview, explicit confirmation, rollback and interruption testing separate from this export change.
