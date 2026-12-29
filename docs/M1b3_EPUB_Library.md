# M1b.3 | Reading EPUBs on iPhone

M1b.3 connects [the Files importer](M1b2_EPUB_Import.md) from [PR #19](https://github.com/owencchapman24/stowaway/pull/19) to the existing Expo app. It uses the normal v7 Library, reader and local storage. It adds no database migration, dependency or network source.

## Using the app

1. In the internal personal build, tap **＋ Add** in the Library and choose **Import EPUB from Files**. The URL field below it still imports SpaceBattles stories. The EPUB diagnostic flag is independent of normal file import.
2. Select an unprotected, reflowable EPUB 2 or 3. Stowaway checks the file, saves a private copy and prepares the sections for offline reading. The prose reader simplifies formatting, can omit images and leaves internal links inactive. Fixed layouts and protected books are outside the supported profile.
3. Choose **Open Contents** and tap **Start Reading** or a section title. Sections follow the spine order. Supplements keep their place. The reader uses the same typography, themes, Previous, Next, Read marks, and saved positions as the rest of the Library.
4. **Continue Reading** uses an actual saved position with a readable body. Selecting an identical file offers the existing book. A repack creates another edition. The short edition label is a visual cue when titles match. The full SHA-256 of the file remains the identity.

A file can be up to 100 MiB. Stowaway checks for a 512 MiB reserve plus working space. The iOS Files picker may make its own temporary copy before the app can inspect the selection. Dismissing the picker or cancelling before publication leaves the Library unchanged. If the outcome of a save is unclear, check the Library before retrying.

## Managing a book

Open the book in Contents and use **…** or scroll to the book actions.

| Action | Effect |
| --- | --- |
| Repair Images from Original | Rebuilds the local image files from the verified EPUB. Existing readable text and progress stay intact. |
| Remove Reading Copy | Requires confirmation. Keeps a verified private original, section entries, Read marks and locators. Removes extracted text and image copies. An unavailable section cannot be opened or resumed. |
| Restore Reading Copy | Refills those same section records from the retained original. Available at the top of Contents when the reading copy is removed. |
| Select Original File | Checks that the selected file matches the saved edition byte for byte. A different file must be imported separately. |
| Remove Book | Requires two confirmations. Removes this edition, the private original and its local progress. Leaves the provider file and other books alone. |
| Retry Cleanup | Rechecks each unfinished file operation for this book. Files that are active, referenced, unrecognized or not provably owned stay protected. |

Repair, restoration and reading-copy removal verify a fresh private copy before switching to it. These operations need temporary working space, even when the goal is to free space. A missing original leaves existing text readable. Full removal is available without a usable original. **Clean Up Unfinished Imports** on the Add screen reclaims abandoned attempts after interruption. Opening screens never initiates file cleanup, selection or repair.

## Implementation and verification boundaries

- The source registry recognizes a file origin separately from fixtures and remote threads. The UI calls guarded source operations. Only the internal personal audience may open Files. Saved reading, Read marks, restoration from local storage, removal and cleanup remain local across audiences. No EPUB metadata grants access to remote update, download, source browsing or Retry Images.
- The repository projects only published editions with matching sidecars. EPUB chapters use explicit spine identities. Reader navigation stays within a book. S2A keeps its separate v1 schema.
- Only app-generated reader pages and validated per-session image copies reach the WebView. Before copying a raster, check the expected package directory, generated name, size, format, dimensions, pixel budget and digest. Missing or corrupt images leave a readable placeholder. Book language is restricted to a conservative tag format.
- Replacement checks the current package generation in the same transaction as the change. The importer recipe, ordered resources and raw resource hashes must match. Repair checks the canonical HTML, sanitizer version, content hash, blocks, links and image slot mappings. Restoration fills unavailable bodies and preserves stable rows. Local operations retain ownership through the final refresh.
- File deletion follows database commit. A driver error after commit triggers readback. Unknown outcomes retain files for explicit recovery. Cleanup checks the affected old or temporary package, protects active reader sessions and keeps outstanding retries separate.
- The independent diff review identified the wrong cleanup target after cancelled repair, cleanup access after relaunch, off-screen progress in long books and ambiguity between editions. The follow-up review passed after fixes.

## M1b.3 local verification

- `npm run check` passed all 1,291 tests in 52 suites, TypeScript, lint, the XML parser pin check and 67 acquisition boundary cases. The EPUB and remediation subsets also passed separately with 403 and 89 tests respectively.
- Expo Doctor passed 21 of 21 checks. Expo reported compatible dependencies. Clean iOS bundle exports succeeded for internal personal use with diagnostics enabled and for public use with diagnostics disabled.
- Three isolated runs of `npm run epub:host-report` each passed 64 of 64 cases with no skips, critical failures or cleanup failures. Each report recorded 45 expected validation rejections and four deliberate cancellations. The longest observed stall was 22.73 ms and the slowest cancellation was 0.83 ms.
- A file-backed SQLite smoke test imported an original illustrated EPUB twice. The second import found the existing edition. All three sections, including the supplement, produced reader HTML with validated local images.

## M1b.4 physical iPhone checks

Owen reported passing all three guided rounds. The [M1b.4 evidence record](M1b4_iPhone_Acceptance.md#evidence-record) identifies which checks below were exercised on the phone. For repeat testing, use original test content and avoid sharing private books or file paths.

1. Verify an existing Library survives upgrade. Check a saved SpaceBattles passage, its Read state, local images and typography.
2. Dismiss Files, select an EPUB, cancel during validation, then retry. Check the provider original remains unchanged. Repeat with an iCloud file and with a file already on the device.
3. Open an illustrated book. Scroll to a distinctive paragraph, change text size, switch sections, and return through Contents. Mark a section Unread. Check the reading position and marks after relaunch.
4. Check a standalone cold start in airplane mode. Confirm text, local images, supplements and Continue Reading. A running Metro session alone cannot establish standalone offline behavior.
5. Reimport the exact book, then a repack with the same title. Confirm the duplicate keeps progress and the repack appears separately. Check cancellation and accessibility at large text sizes on a long book.
6. Exercise repair, remove and restore the reading copy, and try a different original before selecting the exact original. Confirm both cancellation prompts and final full removal on a disposable test book.
7. Interrupt an import and retry cleanup after restart. Check storage pressure and large-book responsiveness where practical. Preserve separate evidence for cases that could only be simulated on the host.
