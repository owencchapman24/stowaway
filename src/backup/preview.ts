import { LIMITS } from '../epub-spike/limits';
import type { Seekable } from '../epub-spike/zip';
import type { SqlConnection } from '../storage/database';
import { BackupError, stageLibraryBackup, type BackupStage } from './library';
import { bounds, ensure } from './stream';

export interface PreviewCounts {
  stories: number;
  editions: number;
  listed: number;
  available: number;
  readCount: number;
  unlisted: number;
  positions: number;
  images: number;
  reading: number;
  style: number;
}

export type PreviewPhase = 'choosing' | 'checking' | 'validating' | 'counting';
export type PreviewResult = { cleanupPending: boolean } & (
  | { status: 'verified'; counts: PreviewCounts; bytes: number;
      testReport?: { matchesSample: boolean; elapsedMs: number; freeMiB: number } }
  | { status: 'unavailable' | 'busy' | 'cancelled' | 'picker' | 'size' | 'space' | 'invalid' | 'storage' }
);

// No titles, paths or other text from the selection leave the scratch database.
// Count current Read marks independently of body availability, including pending chapters.
export async function previewCounts(db: SqlConnection) {
  const counts = await db.getFirstAsync<PreviewCounts>(`SELECT
    (SELECT COUNT(*) FROM stories WHERE source='spacebattles') AS stories,
    (SELECT COUNT(*) FROM stories WHERE source='epub') AS editions,
    COUNT(CASE WHEN e.currently_listed=1 THEN 1 END) AS listed,
    COUNT(CASE WHEN e.currently_listed=1 AND c.body_available=1 THEN 1 END) AS available,
    COUNT(CASE WHEN e.currently_listed=1 AND e.is_read=1 THEN 1 END) AS readCount,
    COUNT(CASE WHEN e.currently_listed=0 AND c.body_available=1 THEN 1 END) AS unlisted,
    COUNT(p.chapter_id) AS positions,
    (SELECT COUNT(DISTINCT relative_path) FROM chapter_images WHERE state='downloaded') AS images,
    (SELECT COUNT(*) FROM settings WHERE key='reading') AS reading,
    (SELECT COUNT(*) FROM settings WHERE key='app-style') AS style
    FROM threadmark_entries e JOIN stories s ON e.story_id=s.id
    LEFT JOIN chapters c ON c.id=e.chapter_id LEFT JOIN reading_positions p ON p.chapter_id=c.id
    WHERE s.source IN ('epub','spacebattles')`);
  ensure(counts && Object.values(counts).every(n => Number.isSafeInteger(n) && n >= 0), 'preview');
  return counts;
}

interface PreviewServices {
  active(): boolean;
  pick(signal: AbortSignal): Promise<Seekable | null>;
  available(): number;
  // Close even an allocation rejected before ownership. Never delete a rejected target.
  allocate(checksum: string): Promise<BackupStage & { close(): Promise<void> }>;
}

export async function previewBackup(services: PreviewServices, signal: AbortSignal,
  progress: (phase: PreviewPhase) => void): Promise<PreviewResult> {
  const stopped = () => signal.aborted || !services.active();
  const space = (bytes: number) => {
    const free = services.available();
    return Number.isSafeInteger(free) && free >= LIMITS.reserve + 2 * bytes;
  };
  let allocation: Awaited<ReturnType<PreviewServices['allocate']>> | undefined;
  let stage: BackupStage | undefined;
  let failure: 'space' | 'storage' | 'invalid' = 'invalid';
  let cleanupPending = false;
  let source: Seekable | null;
  try {
    if (stopped()) return { status: 'cancelled', cleanupPending };
    progress('choosing');
    source = await services.pick(signal);
    if (!source) return { status: 'cancelled', cleanupPending };
  } catch { return { status: stopped() ? 'cancelled' : 'picker', cleanupPending }; }

  async function check(file: Seekable): Promise<PreviewResult> {
    if (stopped()) return { status: 'cancelled', cleanupPending };
    const bytes = file.size;
    if (bytes > bounds.bytes) return { status: 'size', cleanupPending };
    if (!space(bytes)) return { status: 'space', cleanupPending };
    progress('checking');
    stage = await stageLibraryBackup(file, async checksum => {
      progress('validating');
      ensure(!stopped(), 'cancelled');
      failure = 'space';
      ensure(space(bytes), 'space');
      failure = 'storage';
      allocation = await services.allocate(checksum);
      failure = 'invalid';
      return allocation;
    }, signal);
    failure = 'storage';
    progress('counting');
    ensure(!stopped(), 'cancelled');
    return { status: 'verified', counts: await previewCounts(stage.db), bytes, cleanupPending };
  }

  let result: PreviewResult;
  try {
    result = await check(source);
  } catch (error) {
    if (error instanceof BackupError && error.code === 'cleanup') cleanupPending = true;
    if (error instanceof BackupError && error.code === 'occupied') failure = 'storage';
    result = { status: failure, cleanupPending };
  } finally {
    try { source.close(); } catch { result = { status: 'picker', cleanupPending }; }
    // Failed accepted stages are discarded by stageLibraryBackup. On success we own disposal.
    try {
      if (stage) await stage.discard();
      else await allocation?.close();
    } catch { cleanupPending = true; }
  }
  return stopped() ? { status: 'cancelled', cleanupPending } : { ...result, cleanupPending };
}
