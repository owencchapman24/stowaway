# M2.5 | iPhone backup acceptance

**Device acceptance pending.** [M2.4](M2_4_iPhone_Library_Restore.md) merged in [PR #25](https://github.com/owencchapman24/stowaway/pull/25) at `12444c3`. [Main CI #90](https://github.com/owencchapman24/stowaway/actions/runs/52803293329) passed on that commit. The M1b.4 iPhone build predates backup support. The build for this check must include the M2.5 chooser.

## Three short rounds

Use the separately approved internal **backup-diagnostic** build with the existing Stowaway identity and signing setup. Install over the app and keep its data. Before installing, remember a saved book or story and where you stopped. Keep your real backups private. Copy only the generated **Harbor.stowaway** to **On My iPhone**. Keep the original file.

**Stop if you do not see Open Test Library at startup, if you see personal books in the test, or if the confirmation names the wrong Library.** An interruption while creating the first test folder can leave it incomplete. If the Test Library cannot open after Retry, quit and use **Open My Library** on the next launch. Don't reinstall, delete the app or restore over personal data. Leave the installation intact for inspection.

1. **Restore the sample.** Choose **Open Test Library → Restore Backup → Choose Backup from Files**. Pick **Harbor.stowaway**. Look for one story and one EPUB. Tap **Replace Library…** and check that the iPhone alert says **Replace the Test Library?** Confirm. Expect **Library restored**, *Low Water* and *The Buoy Keeper · Sample*. Leave the books unopened for now.
2. **Check the round trip.** Choose **Back Up Library → Create Backup** and a private local folder. Wait for **Backup saved and verified**. In **Preview Backup**, choose the newly named **Stowaway-…** file. Expect **Harbor sample matched** without a cleanup warning. The app compares the verified contents automatically. Opening a book or changing a mark before export can legitimately change the snapshot.
3. **Restart offline.** Force-quit, turn on Airplane Mode with Wi-Fi off and open Stowaway from the Home Screen. Choose **Open Test Library**. Continue Reading should return to **The lost property office** in *Under the Pier*. Go to the previous section for the harbor illustration. Check the first section’s Read mark and the Paper theme. Force-quit and choose **Open My Library** to return to your usual reading. Check the book and passage you remembered.

Report which round passed or where it stopped. If convenient, note the preview time, available space, iOS version and any stalls. Do not share a personal file, path, screenshot of private books or story text. Never fill the phone to manufacture storage pressure.

## What the test protects

Only the `backup-diagnostic` profile opts in with `EXPO_PUBLIC_STOWAWAY_BACKUP_DIAGNOSTIC=enabled`, the explicit internal-personal audience and iOS. This uses the existing app identifier. The app asks at each cold launch before mounting storage. Only the first choice takes effect. Switching requires quitting the process. A link, backup or stored preference cannot set the choice.

- **My Library** keeps its original database, selected root and ordinary reading behavior. All three backup controls and the native backup service are disabled here in this diagnostic build. Other profiles retain their previous behavior.
- **Test Library** uses `Documents/stowaway-backup-test-v1/` with its own marker, `test.db`, documents and restored generations. Preview and export have separate cache roots. Missing or foreign test storage blocks opening instead of falling back to personal storage. The test disables source acquisition and EPUB selection. Only the checked Harbor snapshot, including an identical re-export, can reach replacement confirmation. A fresh check and native confirmation remain mandatory. Test copies stay in the app’s sandbox and occupy space across launches.
- **Preview** stays read-only. The test result compares the verified v1 checksum with the known synthetic one. Elapsed time starts after the picker, includes preview cleanup, and excludes time spent choosing the file. Free space is sampled before preview staging. A matching file does not prove its origin, cloud sync or durable provider storage. Changes to the sample can be previewed but cannot be restored in test mode.

## Automated checks

`npm run test:backup-iphone` runs in `npm run check`. `npm run backup:iphone` runs the same checks and writes the verified sample to `dist/m25-iphone/Harbor.stowaway`. It refuses to replace a different file. Keep generated backups out of Git. The file is unencrypted. It contains only synthetic content and has 41,812 bytes, with whole-file SHA-256 `1a7a3dac1d03b729d0cb6313ef22cc7ca3f6cc48c91a51936474b0697b9f086f`.

The host launches separate Node processes with file-backed SQLite, real temporary files and simulated Expo APIs. The sender imports the illustrated *Low Water* EPUB and creates a sample story, a pending entry and a saved unlisted chapter. The receiving installation has an independent synthetic personal Library. The host checks cancellation, rejection of a different valid file, occupied storage, file preservation and reopening after abrupt process exits.

| Where the host stops | Expected on next launch |
| --- | --- |
| Staged database closed, before verification on a fresh connection | Old Test Library, then cleanup on a confirmed retry |
| Selector transaction writes complete, before SQLite COMMIT | Old Test Library, then cleanup on a confirmed retry |
| SQLite COMMIT complete, before readback or screen refresh | Restored Test Library with its own documents |

After reopening, the host checks the passage, Read marks, Classic app style, Charter 22 on Paper, retained EPUB and regenerated image files. It compares the re-export byte for byte, changes a mark, reopens, restores the independent export and checks that stale writers cannot change the old Library. The expected preview has 4 of 5 chapters available, 2 marked Read, 1 unlisted chapter, 1 saved position, 2 image files and both settings. Personal data in these tests is synthetic. The host checks file digests for the separate installation and an S2A sentinel.

## Evidence record

- **Host verification on Windows with Node 22.23.3.** The final `npm run check` passed the scanner pin, type checking, lint, 78 boundary checks, 1,411 Jest tests in 58 suites and all nine launches of the separate backup harness. `npm run backup:iphone` produced the same verified sample. Existing M2.1–4 corruption, collision, low-space, cancellation, provider and rollback tests remain in place.
- **Corrections and review.** An unstable repository mock caused the initial chooser test to repeat its load. It now uses a stable repository and real timers. The first full run exposed three EPUB picker regressions from constructing a directory on ordinary startup. The original path-only check is back. All 48 focused tests and the complete rerun passed. The independent review caught an ambiguous choice between identical exports. The harness now remembers the receiver’s exact filename and checks that file before and after restore. Follow-up review found no remaining blocker.
- **Expo and EPUB.** The dependency check and all 21 Doctor checks passed. Public, internal EPUB and internal backup iOS bundles exported successfully. The separate serial `npm run epub:host-report` passed all 64 cases with 45 expected validation rejections, four intentional cancellations and no critical or cleanup failures. Its 28.69 ms longest stall and 0.47 ms worst cancellation apply only to host EPUB processing.
- **iPhone evidence** is pending for all three rounds. No host result establishes native file-provider behavior, iOS termination or power-loss recovery, actual memory peaks, cancellation latency, large-Library responsiveness, accessibility or physical acceptance. Record interruptions, low space and other unexercised cases separately. The guided check covers a small local sample.
