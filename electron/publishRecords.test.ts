/**
 * REAL SQLite check of the publish_records table (note_followup's link from a published version to
 * the local file it was made from). Like dbMigration.real.test.ts, it runs the SQL text extracted
 * from electron/db.ts, so a change to the shipped SQL is what gets tested.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { NATIVE_SQLITE_PATH, nativeSqliteAvailable } from './test-helpers/native-sqlite';

const maybeDescribe = nativeSqliteAvailable ? describe : describe.skip;
const dbSrc = readFileSync(join(__dirname, 'db.ts'), 'utf8');

function extractSql(marker: string): string {
  const idx = dbSrc.indexOf(marker);
  if (idx < 0) throw new Error(`marker not found in db.ts: ${marker}`);
  const start = dbSrc.lastIndexOf('`', idx);
  const end = dbSrc.indexOf('`', idx + marker.length);
  return dbSrc.slice(start + 1, end);
}
function extractQuotedSql(marker: string): string {
  const m = dbSrc.match(new RegExp(`'([^']*${marker}[^']*)'`));
  if (!m) throw new Error(`quoted SQL not found: ${marker}`);
  return m[1];
}

const CREATE_SQL = extractSql('CREATE TABLE IF NOT EXISTS publish_records');
const INSERT_SQL = extractSql('INSERT OR IGNORE INTO publish_records');
const SELECT_SQL = extractQuotedSql('FROM publish_records WHERE account_id = \\? AND project_id = \\? AND version_id = \\?');

const record = (overrides: Record<string, unknown> = {}) => ({
  account_id: 'did:privy:aaa', version_id: 'pv-1', project_id: 'p1', version_number: 1, preview_file_id: 'f1',
  preview_relative_path: 'bounce.wav', preview_file_name: 'bounce.wav', preview_checksum: 'a'.repeat(64),
  published_at: '2026-12-24T13:00:00.000Z', ...overrides,
});

maybeDescribe('publish_records (actual db.ts SQL, real SQLite)', () => {
  let Database: any;
  let db: any;
  beforeEach(() => {
    if (!Database) Database = require(NATIVE_SQLITE_PATH);
    db = new Database(':memory:');
  });
  afterEach(() => db?.close());

  it('creates the table on a fresh database and again on an existing one, keeping rows', () => {
    db.exec(CREATE_SQL);
    db.prepare(INSERT_SQL).run(record());
    expect(() => { db.exec(CREATE_SQL); db.exec(CREATE_SQL); }).not.toThrow();
    expect(db.prepare('SELECT COUNT(*) n FROM publish_records').get().n).toBe(1);
    const columns = db.prepare('PRAGMA table_info(publish_records)').all().map((c: any) => c.name);
    expect(columns).toEqual(['account_id', 'version_id', 'project_id', 'version_number', 'preview_file_id',
      'preview_relative_path', 'preview_file_name', 'preview_checksum', 'published_at']);
  });

  it('reads a record only for the account and project it was published under', () => {
    db.exec(CREATE_SQL);
    db.prepare(INSERT_SQL).run(record());
    expect(db.prepare(SELECT_SQL).get('did:privy:aaa', 'p1', 'pv-1')).toMatchObject({ preview_file_name: 'bounce.wav', version_number: 1 });
    expect(db.prepare(SELECT_SQL).get('did:privy:bbb', 'p1', 'pv-1')).toBeUndefined();
    expect(db.prepare(SELECT_SQL).get('did:privy:aaa', 'p2', 'pv-1')).toBeUndefined();
  });

  it('keeps the first record of a version: a repeat confirmation does not move it', () => {
    db.exec(CREATE_SQL);
    db.prepare(INSERT_SQL).run(record());
    db.prepare(INSERT_SQL).run(record({ preview_checksum: 'b'.repeat(64), published_at: '2026-12-25T00:00:00.000Z' }));
    expect(db.prepare(SELECT_SQL).get('did:privy:aaa', 'p1', 'pv-1')).toMatchObject({ preview_checksum: 'a'.repeat(64), published_at: '2026-12-24T13:00:00.000Z' });
  });

  it('stores nothing for a record without a checksum or file (OR IGNORE skips the NOT NULL violation)', () => {
    db.exec(CREATE_SQL);
    db.prepare(INSERT_SQL).run(record({ preview_checksum: null }));
    db.prepare(INSERT_SQL).run(record({ version_id: 'pv-2', preview_relative_path: null }));
    expect(db.prepare('SELECT COUNT(*) n FROM publish_records').get().n).toBe(0);
  });
});
