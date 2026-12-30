# M2.1 | Local Library backup and isolated restore

**Internal implementation on `feat/m2-1-library-backup`**, based on [the M1b.4 merge](https://github.com/owencchapman24/stowaway/commit/915bb16bb21c74a965f422a46c63d946186073f8). The [multi-source roadmap](Stowaway_Multi_Source_Architecture_Report.pdf#page=29) puts backup after EPUB support and before changed-file reconciliation or additional sources. M1b.2–4 delivered the import and lifecycle work originally described under M1c and M1d. See the [physical evidence and limits](M1b4_iPhone_Acceptance.md#evidence-record).

This first part of M2 tests whether one backup can rebuild the combined Library in independent storage. It has **no iPhone controls or live replacement path**. The existing M1b.4 build cannot create backups.

## What survives

| Included | Left out |
| --- | --- |
| SpaceBattles stories, fixture, EPUB editions, identities, ordering, metadata and update times | Unfinished EPUB attempts and staged chapters |
| Canonical chapters, pending entries, removed reading copies and saved unlisted sections | Disposable reader pages, S2A storage and SQLite implementation files |
| Read marks, passage locators, expanded spoilers, reading preferences and app style | In-flight operations, ownership markers, unrelated settings and source permissions |
| Retained originals, import recipes, resource mappings, referenced fixture and downloaded images | External provider files and unreferenced assets |

An unavailable body stays unavailable. Its locator can legitimately describe an older content hash. Pending chapters can have manifest entries before their first body exists. An EPUB’s reading copy must be entirely present or entirely removed. Images already marked omitted or pending require no payload. This prototype rejects incomplete snapshots if any referenced file is missing or corrupt.

## Protocol

- **Snapshot.** `exportLibraryBackup` in `src/backup/library.ts` reads through the same serialized SQLite transaction queue as normal writers. A transaction sees committed WAL data and protects the immutable file references through the last payload read. Later writes wait. The caller supplies a fresh private destination, closes it on every path and discards incomplete output.
- **Format.** A four-byte big-endian unsigned length precedes each UTF-8 JSON array. The header `["stowaway-library",1,7]` declares backup format 1 and schema 7. Each of the nine tables in `rows.ts` has a name and count record followed by one array per row in fixed column order. A final count record names `files`. Raw file payloads follow in sorted, deduplicated path order with lengths from validated references. A final 32-byte SHA-256 digest covers all preceding bytes. It is emitted after the export transaction commits.
- **Restore.** `stageLibraryBackup` checks the entire stream and header before requesting an isolated allocation. Use a fresh database and empty private document root with exclusive file creation. Never supply the live database. The stage runs the app’s migrations and binds primitive values into known columns. It derives file paths from validated references, checks lengths, raster metadata and digests, and regenerates ownership markers. It verifies the input again during decoding. Before commit, it re-exports the staged database and files into a checksum, compares against the original and runs SQLite integrity and foreign-key checks.
- **Content.** Stored markup must reproduce the allowlisted serialization, block IDs, safe links and content hash. Verification accounts for generated spoiler summaries, the bundled image and nested placeholders. The EPUB processor re-reads retained originals to verify the edition, resource hashes, spine, recipe, metadata and saved chapter/image associations. Backup metadata grants no network access.
- **Ownership.** Callers own input handles, output destinations and the allocation until accepted. An occupied target is refused without deletion. Failure after accepting a private stage invokes its scoped discard callback. A cleanup failure is reported separately. The successful stage belongs to the caller. There is no implicit merge, overwrite, repair or acquisition.
- **Limits.** The current engineering budgets are 2 GiB minus one byte per archive, 16 MiB per framed record, 500,000 rows, 50,000 unique payloads and 64 KiB per stream operation. Individual records and rasters can be held in memory. These limits are provisional until measured on a phone. The format is plaintext and contains private reading data. Checksums detect corruption and provide no proof of authorship. Never publish or commit a personal backup.

## Verification

Run `npm test -- --runTestsByPath tests/integration/library-backup.test.ts` for the focused suite. Tests use disposable real SQLite databases with WAL and file-backed storage. They exercise reopen, byte-identical re-export, restoration after removing a reading copy, concurrent writer ordering, stale locators, malformed and resealed inputs, changed provider reads, collision refusal and injected failures. Nothing reads a personal Library.

The host test also imports both editions of *Low Water* and the 300 sections of *Harbor Log* from the [M1b.4 iPhone kit](M1b4_iPhone_Acceptance.md). It removes the provider selection before export, checks each restored table of contents including Read marks, and removes the repacked edition from the isolated copy. The original keeps its saved passage and image. The source Library retains both editions.

Full verification takes time because it reads each retained EPUB during export and again from the restored files. The serialized writer is occupied while the snapshot is being taken. Measure memory, free space, elapsed time, cancellation latency and responsiveness on the phone before making this a user-facing operation.

### Local results

On Windows with Node 22.23.3, `npm run check` passed type checking, lint, 67 boundary tests and 1,306 Jest tests in 53 suites, including 13 backup cases. The separate `npm run epub:host-report` passed 64 of 64. Its 49 notes matched 45 expected validation rejections and four expected cancellations. There were no critical or cleanup failures. This diagnostic measures the EPUB processor only.

The online Expo dependency check, all 21 Expo Doctor checks and the public and internal-personal iOS bundle exports passed. No native build, on-device backup, real Library export or replacement was performed. M1b.4 phone evidence applies only to that earlier build.

## Remaining M2 work

[M2.2](M2_2_iPhone_Backup_Export.md) implements export to a chosen iPhone Files folder. [M2.3](M2_3_iPhone_Backup_Preview.md) adds the read-only preview portion of step 2. [M2.4](M2_4_iPhone_Library_Restore.md) implements confirmed replacement and interruption recovery. Physical device verification remains separate.

1. Connect the primitives to iPhone storage and Files. Pause acquisition, settle reader writes and block new mutations while capturing a snapshot. Preflight disk space, respect backgrounding and cancellation, and verify a completed temporary file before offering it for sharing.
2. Offer a read-only restore preview with counts and clear replacement warnings. Preserve the current database and documents through explicit confirmation, an interruption-safe switch, reopening and verification. Recover the previous Library if any step fails. Rebind the cached connection and repository handles together.
3. Exercise portability, storage pressure, collision handling and interrupted recovery with synthetic data first. Verify standalone offline launches on an iPhone before recording device acceptance. Keep changed-package reconciliation, additional origins and public distribution separate.
