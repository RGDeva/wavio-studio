/**
 * The one query that feeds Sample Scout: Studio's indexed files, newest first, capped.
 *
 * Shared by db.ts (find_samples and the other main-process readers) and the Sample Insight
 * worker, which opens its own read-only connection. Both read the same rows with the same
 * text, so a background ranking and an interactive one start from the same library.
 *
 * Measured on a 20,000-row library: the read takes about 38 ms (median) through the existing
 * idx_files_modified index; almost all of it is building the row objects, not the scan. The
 * cap keeps a 50,000-row library at about 63 ms. Neither needs a new index or a schema change.
 *
 * Imports nothing at runtime so the worker can load it from outside app.asar.
 */

/** Sample Scout ranks at most this many of the newest indexed files. */
export const SAMPLE_LIBRARY_LIMIT = 20_000;

export const SAMPLE_LIBRARY_SQL = `
    SELECT id, file_path, file_name, file_type, bpm, key_note, duration, role, project_id, checksum, local_status
    FROM files
    WHERE local_status IS NOT 'missing'
    ORDER BY modified_at DESC
    LIMIT ?
  `;

export interface SampleLibraryRow {
  id: string; file_path: string; file_name: string; file_type: string | null; bpm: number | null; key_note: string | null;
  duration: number | null; role: string | null; project_id: string | null; checksum: string | null; local_status: string | null;
}

/** The part of a better-sqlite3 connection this needs, so the worker and db.ts share it without importing each other. */
export interface SqlReader { prepare(sql: string): { all(...params: unknown[]): unknown[] } }

export function readSampleLibrary(db: SqlReader, limit = SAMPLE_LIBRARY_LIMIT): SampleLibraryRow[] {
  return db.prepare(SAMPLE_LIBRARY_SQL).all(limit) as SampleLibraryRow[];
}
