import { checkAbort } from '../epub-spike/limits';
import type { SqlConnection, SqlValue } from '../storage/database';
import { bounds, ensure, type Decoder, type Encoder } from './stream';

// This column order is part of format v1. Never select *, import schema or execute input as SQL.
const tables = ([
  ['stories', 'id source thread_id title author source_url primary_category_id last_update_attempt_at last_update_success_at'],
  ['threadmark_entries', 'story_id post_id chapter_id title position source_url currently_listed is_read'],
  ['chapters', 'id story_id post_id title position html content_hash sanitizer_version block_ids links image_discovery body_available'],
  ['reading_positions', 'chapter_id content_hash block_id block_offset progression expanded_spoilers updated_at'],
  ['settings', 'key value'],
  ['assets', 'id relative_path byte_length'],
  ['local_imports', 'story_id package_id package_relative_path package_sha256 package_bytes importer_version opf_path imported_at metadata_json'],
  ['local_import_entries', 'story_id post_id resource_path opf_item_id resource_sha256 role'],
  ['chapter_images', 'chapter_id slot block_id source_url alt state reason relative_path format byte_length width height digest'],
] as const).map(([name, fields]) => ({ name, columns: fields.split(' ') }));

const integers = new Set(['last_update_attempt_at', 'last_update_success_at', 'position', 'currently_listed',
  'is_read', 'body_available', 'updated_at', 'byte_length', 'package_bytes', 'imported_at', 'slot', 'width', 'height']);
const largeFields = new Set(['html', 'block_ids', 'links', 'expanded_spoilers']);
const fieldLimits: Record<string, number> = {
  source_url: 4096, block_id: 64, alt: 200, reason: 128, digest: 64, state: 16, format: 8, relative_path: 256,
};

function checkRow(table: typeof tables[number], values: unknown[]): asserts values is SqlValue[] {
  ensure(values.length === table.columns.length, 'column count');
  table.columns.forEach((column, i) => {
    const v = values[i];
    if (v === null) {
      ensure(['primary_category_id', 'last_update_attempt_at', 'last_update_success_at'].includes(column) ||
        (table.name === 'chapter_images' && ['source_url', 'reason', 'relative_path', 'format', 'byte_length', 'width', 'height', 'digest'].includes(column)), 'null');
    } else if (integers.has(column)) {
      ensure(typeof v === 'number' && Number.isSafeInteger(v) && v >= 0, 'integer');
    } else if (column === 'progression' || column === 'block_offset') {
      ensure(typeof v === 'number' && Number.isFinite(v) && v >= 0, 'locator');
    } else {
      const limit = column === 'source_url' && table.name === 'chapter_images' ? 2048 :
        largeFields.has(column) ? bounds.frame : fieldLimits[column] ?? 65536;
      ensure(typeof v === 'string' && !v.includes('\0') && v.length <= limit, 'text');
    }
  });
  if (table.name === 'settings') ensure(values[0] === 'reading' || values[0] === 'app-style', 'setting');
}

export async function exportRows(tx: SqlConnection, out: Encoder, signal?: AbortSignal) {
  const version = await tx.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
  ensure(version?.user_version === 7, 'database version');
  let total = 0;
  for (const table of tables) {
    const { name, columns } = table;
    const filter = name === 'settings' ? "key IN ('reading','app-style')" : '1';
    const count = await tx.getFirstAsync<{ n: number }>(`SELECT COUNT(*) AS n FROM ${name} WHERE ${filter}`);
    ensure(count && total + count.n <= bounds.rows, 'row count');
    await out.frame([name, count.n]);
    // Keyset reads bound memory to one logical record, even for a large offline library.
    let previous = Number.MIN_SAFE_INTEGER;
    for (let i = 0; i < count.n; i++) {
      checkAbort(signal);
      const row = await tx.getFirstAsync<Record<string, SqlValue>>(
        `SELECT rowid AS sequence, ${columns.join(',')} FROM ${name} WHERE rowid > ? AND ${filter} ORDER BY rowid LIMIT 1`, previous);
      ensure(row && typeof row.sequence === 'number' && Number.isSafeInteger(row.sequence), 'row sequence');
      previous = row.sequence;
      const values = columns.map((column) => row[column]);
      checkRow(table, values);
      await out.frame(values);
    }
    total += count.n;
  }
  return total;
}

export async function stageRows(tx: SqlConnection, input: Decoder) {
  let total = 0;
  for (const table of tables) {
    const { name, columns } = table;
    const record = await input.frame(128), count = record[1];
    ensure(record.length === 2 && record[0] === name && typeof count === 'number' &&
      Number.isSafeInteger(count) && count >= 0 && total + count <= bounds.rows, 'table or row count');
    const sql = `INSERT INTO ${name}(${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`;
    for (let i = 0; i < count; i++) {
      const values = await input.frame();
      checkRow(table, values);
      await tx.runAsync(sql, ...values);
    }
    total += count;
  }
  return total;
}
