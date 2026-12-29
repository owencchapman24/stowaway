# M1b.4 | Standalone iPhone acceptance

**All three guided iPhone rounds passed**, as reported by Owen and recorded on 29 December 2026 UTC. They covered illustrated EPUB reading, offline persistence, duplicate handling, reading-copy restoration and cancellation followed by a successful 300-section import. The [evidence record](#evidence-record) distinguishes these results from the longer checklist below.

## Candidate and setup

- [PR #20](https://github.com/owencchapman24/stowaway/pull/20) merged at [`fce2574`](https://github.com/owencchapman24/stowaway/commit/fce2574403aa50b11094cb3c3ab3647d0b4e2124). [Main CI #80](https://github.com/owencchapman24/stowaway/actions/runs/52435028595) passed. This is the app under test. Subsequent test kit and checklist edits run only on the host.
- [Internal EAS build 4eff21da](https://expo.dev/accounts/stowaway/projects/stowaway/builds/4eff21da-2822-4905-b6ff-c8cd1f7fb004) finished on 29 December 2026 UTC. EAS reported an iOS artifact for the exact merge commit. It used the `epub-diagnostic` profile, the existing ad hoc credentials and `com.owencchapman.stowaway`. Identify it by build ID and commit because earlier builds also show 0.1.0 (1).
- Run `npm run epub:iphone` to regenerate `dist/m1b4-iphone/Stowaway-M1b4.zip`. In Files, tap the ZIP to expand it. Copy the folder to **On My iPhone**. Keep an identical copy of the first EPUB in iCloud Drive for the provider check if available. The kit contains original material and a short checklist. Leave the ZIP, generated books and personal reports out of Git.

| Files selection | Expected Library entry | What to look for |
| --- | --- | --- |
| `Low-Water.epub` | Low Water · BF791762 | Three sections, two harbor illustrations, one supplement |
| `Low-Water-Repack.epub` | Low Water · 1AA4DE05 | Identical resources with different ZIP compression, fresh reading state |
| `Harbor-Log.epub` | Harbor Log · 2400047C | 300 ordered sections from Watch 001 to Watch 300, with an image every tenth watch starting at 001 |

## Full checklist for repeat testing

1. **Before installing**, note a saved SpaceBattles story's downloaded count, Read state, passage, image if present, font and size. Open the EAS link on the registered iPhone and install over Stowaway. Launch from the Home Screen. Check those same items and Previous/Next without a live update. If old content is missing, stop and preserve the installation. Do not reset, reinstall or reimport to mask a migration failure.
2. **Use Library → ＋ Add → Import EPUB from Files.** Dismiss once and check that nothing was added. Pick the local original. Open Contents and use Start Reading. Check the picture in *The Spare Key*, navigate to the *From the Tide Book* supplement and verify its picture. Return to *Under the Pier*, stop at **The lost property office**, change the text size and return to Contents. Keep the first section Read and the supplement Unread.
3. **Check the two editions.** Import exactly the same bytes again, using iCloud Drive if available. Expect “Already in your Library”, the same marks and the same passage. Import the repack separately. Check both edition labels and fresh Read state for the repack. Leave the repack unread.
4. **Manage only the original BF791762** in Contents → **…**. Choose Repair Images from Original. Cancel Remove Reading Copy once, then confirm it. No section should be readable until restored. Select Original File must reject the repack without changing the book. Select the exact original to restore. Remove its reading copy again, turn networking off and use Restore Reading Copy without Files. Recheck both images, marks and the saved passage. Repair and restoration require working space.
5. **Test two offline cold starts.** Leave the original at the heading in step 2 as the most recently read book. Force-quit, enable Airplane Mode and check Wi-Fi is off. Launch the standalone app from the Home Screen. Verify Continue Reading, pictures, marks and text size. Change a mark and move to another passage, then return to Contents. Force-quit and launch again while still offline. Verify the new state and reopen the saved SpaceBattles story. Expo Go has separate storage and cannot establish this result.
6. **Interrupt Harbor Log.** With the local file, cancel during “Checked … sections”. Retry and force-quit during that same phase. Relaunch. Expect no partial book. Run **＋ Add → Clean Up Unfinished Imports** twice. Record both messages. Backgrounding can cancel cleanly before termination. “No unfinished imports found” alone leaves abandoned-file recovery unproven. A late save can win, in which case expect one complete book. Finish one import and check first and last sections, responsiveness and readable controls at large text size.
7. **Remove only the disposable repack 1AA4DE05.** Cancel at each prompt on separate attempts, then confirm both. Check that BF791762, its progress, the saved SpaceBattles story and the provider files survived. If storage happens to be low, record the outcome and any retry. Never deliberately fill the phone. Leave unobserved cases unverified.

**Separate processor regression.** From Library → EPUB feasibility diagnostic, run **Run Extended Suite** once in the foreground. Save the synthetic JSON report with **Export JSON Report**. Look for overall PASS, 64/64, no skips, critical or cleanup failures, processing stall ≤250 ms and cancellation ≤1,000 ms. Keep preparation timing separate. The diagnostic's file picker processes a file without adding it to the Library. Its report cannot verify the persistence steps above.

## Evidence record

Owen confirmed the Files button and picker cancellation, then reported a pass for each guided round. Round 1 covered reading, round 2 covered offline restarts and round 3 covered book management and import cancellation. The table uses the full checklist numbers. The app appeared to have been updated before testing began, so there was no pre-upgrade baseline.

| Check | Physical result |
| --- | --- |
| 1 · Upgrade and existing SpaceBattles data | Existing stories worked offline. Pre-upgrade counts, settings and exact migration path remain unverified. |
| 2 · Files and local reading | Passed. The import button was visible, Files dismissal showed the cancellation message and Low Water opened with three sections, the first illustration and working Next/Previous. |
| 3 · Duplicate and repack | Passed. Stowaway recognized the original Low Water file on reimport and listed the repack separately. iCloud-specific behavior and independent Read marks for the repack remain unverified. |
| 4 · Reading-copy removal and restoration | Passed. Removing and restoring the original book’s reading copy preserved progress. Image repair, mismatched file rejection, exact-file reselection and restoration with networking disabled were not separately checked. |
| 5 · Both offline launches | Passed for the checks performed. Continue Reading returned to the saved passage in Under the Pier with networking off. Images and saved SpaceBattles stories worked offline. A changed reading position and Read/Unread mark survived the second offline restart. |
| 6 · Cancellation and retry | Passed. Owen cancelled Harbor Log midway, retried and imported all 300 sections. Force-quitting during import and clearing abandoned files were not exercised on the phone. |
| 7 · Full book removal and confirmation prompts | Untested on this device. The guided round removed only the reading copy. |
| Low space, accessibility and other conditional observations | Unverified. |
| Separate Extended diagnostic | No device report for this build. The 64-case result below is from the host. |

These results are user-reported. The installed build ID, device model, iOS version, specific Files provider, supplement image and typography persistence were not independently confirmed. For future runs, record these details and preserve any failed attempts without sharing personal prose, account details or file paths.

## Automated evidence

On Windows with Node 22.23.3, the local M1b.4 test changes passed the following checks.

- `npm run check` passed the XML parser pin, TypeScript, lint, 67 acquisition boundary cases and 1,293 Jest tests in 52 suites. This includes both new kit tests. The earlier main CI run covered the 1,291 tests present on the build commit.
- `npx expo install --check` found compatible dependencies. `npx expo-doctor` passed 21 of 21 checks. The public and internal iOS bundle exports passed on the merge commit in CI.
- `npm run epub:host-report` ran alone after the tests. All 64 cases passed with no skips, critical failures or cleanup failures. The longest processing stall was 19.54 ms and worst cancellation was 0.70 ms. The 49 notes cover 45 expected validation rejections and four intentional cancellations.
- `npm run epub:iphone` reproduced the exact M1b.3 Low Water file. Independent ZIP reads verified the three transferred file hashes against the generated manifest. Both Low Water editions contain the same eight uncompressed resources. A separate review found no blocking issues.

The kit tests use the normal importer, temporary files and a file-backed SQLite database. They cover a duplicate, same-title edition isolation, a retained locator and Read state, local image rendering after restoration, simulated cleanup failure, recovery after reopening, and a complete 300-section retry. They cannot reproduce native provider interaction, iOS termination, WebView layout, actual disk pressure or a standalone installation.
