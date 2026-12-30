# M2.3 | Preview a Library backup on iPhone

The internal personal iPhone app can check a backup from [M2.2 export](M2_2_iPhone_Backup_Export.md), merged in [PR #23](https://github.com/owencchapman24/stowaway/pull/23) at `0bd8020`. Preview leaves your Library unchanged. The installed M1b.4 build predates both backup controls. Neither has physical acceptance yet.

## Preview a backup

1. At the bottom of the Library, tap **Preview Backup → Choose Backup from Files**. Select a trusted `.stowaway` file. Backups are unencrypted. The app can detect damage but cannot establish who made a backup.
2. Keep Stowaway open while it checks the file. **Backup checked** shows the size and what the file contains. Choose **Done** to leave or **Choose Another Backup** to start over.

There is no Restore button. **A future restore would replace the entire Library and settings. Newer books and progress could be lost.** This preview authorizes no changes and keeps no reusable restore target.

## Reading the counts

| Preview row | What it counts |
| --- | --- |
| SpaceBattles stories and EPUB editions | Imported stories and distinct editions, even when titles match or a reading copy has been removed |
| Chapters available offline | Current entries with readable text out of all current entries, including EPUB sections |
| Chapters marked Read | Current Read marks independent of downloads, including chapters awaiting text |
| Saved chapters no longer listed | Unlisted chapters with available text, separate from the current chapter totals |
| Saved positions | Stored chapter positions, including retained positions for removed reading copies or unlisted chapters |
| Image files | Distinct downloaded image paths, counting shared illustrations once |
| Settings | Presence of reader preferences and App Style |

The built-in sample is excluded from these counts. No titles, prose, file names, source URLs or provider error details appear in the preview. The format has no reliable creation timestamp. Checking one selection gives no assurance that a cloud provider has finished syncing other copies.

## Cancellation and cleanup

Cancel in Files or use **Cancel** during verification. VoiceOver calls the button **Cancel preview**. Leaving the screen or backgrounding cancels pending work. The picker may briefly make the app inactive as it closes. A new selection clears the previous counts immediately. If verification fails, check available iPhone storage and try again or choose another backup.

After a force-quit or cleanup warning, reopen **Preview Backup → Clear Temporary Previews**. This only retries removal of marked, inactive private preview files. The app leaves unknown contents, occupied allocations, unmarked folders and provider selections alone. A crash during setup can leave unmarked SQLite files before any Library content is staged. Empty unmarked directories are harmless. A failed native close keeps the affected allocation protected until restart. iOS manages its own picker copies. No secure erasure guarantee is made.

## Implementation

- The Library and the guarded native operation both require iOS and `internal-personal`. Export and preview share a busy flag through picker dismissal and cleanup. Preview has no reason to acquire the live Library writer, perform network requests, start source operations, change acquisition permissions, touch S2A or render imported HTML.
- The adapter borrows a read-only file handle, accepts only a single selection and bounds reads to 64 KiB. It checks the archive limit and allows for twice the file size plus a 512 MiB reserve before verification and again before allocating storage. SQLite and provider overhead vary. Storage failure can still stop processing.
- [M2.1 validation](M2_1_Library_Backup.md) checks the checksum and the v1 header for schema v7 before allocation, then hashes the input again during decoding. A fresh SQLite database under `Paths.cache/stowaway-previews-v1/<uuid>/` supports Expo’s separate transaction connections. Both the database and workspace must pass emptiness checks before an ownership marker is written.
- All staged originals, rasters and EPUB ownership records share one private file with bounded, non-overlapping byte ranges. Logical paths are in-memory keys. No archive name becomes a filesystem path. The same validation checks stored content, package identities, original EPUB processing, images, relationships, integrity and the complete regenerated snapshot. A single SQL result provides counts only after successful validation.
- The caller closes the selection on every outcome. A failed accepted stage is discarded by the verifier. A successful stage is discarded after counting, even if counting fails. Cleanup checks the UUID and marker, permits only the fixed payload, SQLite and sidecar names, and checks for an empty directory before removal. A cleanup warning is separate from the validation result.

## Verification

The synthetic Files tests use a simulated Expo provider and real file-backed host SQLite. They export the illustrated *Low Water* after removing the original selection, preview the export and check for closed handles and an unchanged provider file. Cases include corrupted, altered and resealed data, storage pressure, cancellation, collisions, count failure, readback failure and explicit cleanup. The mixed Library suite checks saved unlisted chapters, pending downloads, repeat image placements, removed reading copies, same-title editions and the 300-section *Harbor Log*. UI tests cover build restrictions, warnings, duplicate taps, stale results, backgrounding, cleanup and the absence of any restore action.

The independent diff and security review identified an interrupted-cleanup edge case and ambiguous verification errors. The updated cleanup skips empty unmarked folders and leaves their contents protected if they are populated. Verification failure now advises checking free space before trying another copy.

### Local results

On Windows with Node 22.23.3, `npm run check` passed type checking, lint, 72 boundary checks and 1,373 Jest tests in 56 suites. The initial focused screen test timed out while loading React Native. Moving the cold render into setup kept the original timeout and assertions. After a deferred list update warning during the full run, the screen tests now flush pending timers inside React’s `act`. The 41 preview and backup screen tests passed again without that warning. Type checking and lint also passed again.

The Expo dependency check, all 21 Expo Doctor checks and the public and internal-personal iOS bundle exports passed. The separate serial `npm run epub:host-report` passed all 64 cases with 45 expected validation rejections, four expected cancellations and no critical or cleanup failures. The diagnostic measures EPUB processing only. No native build, personal backup or live replacement was performed.

## Still to verify

A future internal build should use synthetic data for a short Files round trip, including cancellation, reopening, cleanup and comparing the original Library before and after preview. Check real provider behavior, available space, peak memory, responsiveness and cancellation latency. Physical evidence from [M1b.4](M1b4_iPhone_Acceptance.md) applies only to that earlier build.

Live restore needs separate work on explicit confirmation, fresh validation, preserving the previous Library, an interruption-safe switch, reopening and rebinding all handles, rollback and offline cold starts. Preview never switches storage.
