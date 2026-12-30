import Database from 'better-sqlite3';
import path from 'path';
import { app } from 'electron';
import crypto from 'crypto';
import { statSync } from 'node:fs';

let db: Database.Database;

export function getDb(): Database.Database {
  return db;
}

/** Testing entry point — takes an explicit path (use ':memory:' in tests). */
export function initDatabaseForTesting(dbPath: string): Database.Database {
  return _initDatabaseAtPath(dbPath);
}

export function initDatabase(opts: { dbName?: string } = {}): Database.Database {
  const userDataPath = app.getPath('userData');
  const dbName = opts.dbName ?? 'wavio-studio.db';
  const dbPath = path.join(userDataPath, dbName);
  return _initDatabaseAtPath(dbPath);
}

function _initDatabaseAtPath(dbPath: string): Database.Database {
  const instance = new Database(dbPath);
  db = instance;
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  // ── Base tables — MUST run before any ALTER TABLE migration below ────────────
  // Root cause of a recurring "no such column: local_status" error: on a truly
  // fresh database, ALTER TABLE ... ADD COLUMN against a table that doesn't
  // exist yet throws "no such table", which the migrations' try/catch silently
  // swallows (indistinguishable from "column already exists"). The base
  // CREATE TABLE IF NOT EXISTS statements used to run much later in this
  // function — so a first-ever launch created `files`/`projects`/etc. with
  // their bare original schema, permanently missing every column that was
  // meant to be added by a later ALTER migration (local_status,
  // reconciled_from, cloud_asset_id, classifier_role, etc.), until a second
  // app restart happened to patch them in (ALTER now succeeds once the table
  // exists). Moved here so a fresh DB is fully migrated on its very first launch.
  db.exec(`
    CREATE TABLE IF NOT EXISTS audio_facts (
      file_id TEXT PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
      checksum TEXT NOT NULL,
      facts TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      project_name TEXT NOT NULL,
      file_path TEXT NOT NULL UNIQUE,
      daw_type TEXT NOT NULL,
      file_size INTEGER DEFAULT 0,
      version_count INTEGER DEFAULT 1,
      sync_status TEXT DEFAULT 'pending',
      cloud_id TEXT,
      cloud_version_id TEXT,
      created_at TEXT NOT NULL,
      modified_at TEXT NOT NULL,
      last_synced_at TEXT
    );

    CREATE TABLE IF NOT EXISTS files (
      id TEXT PRIMARY KEY,
      project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
      file_path TEXT NOT NULL,
      file_name TEXT NOT NULL,
      file_type TEXT NOT NULL,
      file_size INTEGER DEFAULT 0,
      sync_status TEXT DEFAULT 'pending',
      cloud_url TEXT,
      cloud_asset_id TEXT,
      checksum TEXT,
      bpm INTEGER,
      key_note TEXT,
      duration REAL,
      role TEXT DEFAULT 'unknown',
      created_at TEXT NOT NULL,
      modified_at TEXT NOT NULL,
      -- Project Brain lifecycle: when Wavi FIRST indexed this file, and when it
      -- last confirmed the file still exists. created_at/modified_at are the
      -- file's own timestamps and say nothing about what Wavi knows, so
      -- "indexed since" and "missing since" were previously unanswerable.
      discovered_at TEXT,
      last_seen_at TEXT
    );

    CREATE TABLE IF NOT EXISTS private_checkpoints (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      checksum TEXT NOT NULL, modified_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS checkpoint_project ON private_checkpoints(project_id);
    CREATE TABLE IF NOT EXISTS invite_drafts (
      owner TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      draft TEXT NOT NULL, PRIMARY KEY(owner, project_id)
    );
    CREATE TABLE IF NOT EXISTS sync_queue (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      file_id TEXT,
      file_name TEXT,
      type TEXT NOT NULL,
      status TEXT DEFAULT 'pending',
      priority INTEGER DEFAULT 5,
      retries INTEGER DEFAULT 0,
      max_retries INTEGER DEFAULT 3,
      error_message TEXT,
      upload_offset INTEGER DEFAULT 0,
      upload_url TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      next_retry_at TEXT
    );

    CREATE TABLE IF NOT EXISTS activity_log (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      message TEXT NOT NULL,
      project_id TEXT,
      file_id TEXT,
      metadata TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS versions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      file_path TEXT NOT NULL,
      file_size INTEGER DEFAULT 0,
      checksum TEXT,
      cloud_url TEXT,
      created_at TEXT NOT NULL
    );
  `);

  // Schema migrations — safe to run on existing DBs (better-sqlite3 is sync)
  try { db.exec('ALTER TABLE sync_queue ADD COLUMN file_name TEXT'); } catch { /* column already exists */ }
  try { db.exec('ALTER TABLE files ADD COLUMN bpm INTEGER'); } catch { /* column already exists */ }
  try { db.exec('ALTER TABLE files ADD COLUMN key_note TEXT'); } catch { /* column already exists */ }
  try { db.exec('ALTER TABLE files ADD COLUMN duration REAL'); } catch { /* column already exists */ }
  try { db.exec("ALTER TABLE files ADD COLUMN role TEXT DEFAULT 'unknown'"); } catch { /* column already exists */ }
  // Version enhancements
  try { db.exec("ALTER TABLE versions ADD COLUMN label TEXT DEFAULT 'version'"); } catch { /* already exists */ }
  try { db.exec("ALTER TABLE versions ADD COLUMN version_type TEXT DEFAULT 'project'"); } catch { /* already exists */ }
  try { db.exec("ALTER TABLE versions ADD COLUMN confirmed INTEGER DEFAULT 1"); } catch { /* already exists */ }
  try { db.exec('ALTER TABLE versions ADD COLUMN cloud_version_id TEXT'); } catch { /* already exists */ }
  // Bounce candidates — files awaiting user confirmation
  try { db.exec(`CREATE TABLE IF NOT EXISTS bounce_candidates (
    id TEXT PRIMARY KEY,
    project_id TEXT,
    file_path TEXT NOT NULL,
    file_name TEXT NOT NULL,
    file_size INTEGER DEFAULT 0,
    checksum TEXT,
    role TEXT DEFAULT 'unknown',
    detected_at TEXT NOT NULL,
    status TEXT DEFAULT 'pending'
  )`); } catch { /* already exists */ }
  // Migrations for bounce_candidates
  try { db.exec('ALTER TABLE bounce_candidates ADD COLUMN checksum TEXT'); } catch { /* already exists */ }
  // Retry time gate: prevents immediate re-processing of 'retrying' rows after restart
  try { db.exec('ALTER TABLE sync_queue ADD COLUMN next_retry_at TEXT'); } catch { /* already exists */ }
  // Store cloud asset ID returned by register-asset so share link creation can use it
  try { db.exec('ALTER TABLE files ADD COLUMN cloud_asset_id TEXT'); } catch { /* already exists */ }
  // Store cloud project_version ID returned by daw-sync so share links can reference versions
  try { db.exec('ALTER TABLE projects ADD COLUMN cloud_version_id TEXT'); } catch { /* already exists */ }
  try { db.exec("ALTER TABLE projects ADD COLUMN share_excluded_file_ids TEXT NOT NULL DEFAULT '[]'"); } catch { /* already exists */ }
  // Rename/move reconciliation: track files that have gone missing so UI can show them
  // and reconciliation logic can relink them if they reappear at a new path.
  try { db.exec("ALTER TABLE files ADD COLUMN local_status TEXT DEFAULT 'present'"); } catch { /* already exists */ }
  // Reconciliation: stores the new path after a confident rename/move match
  try { db.exec('ALTER TABLE files ADD COLUMN reconciled_from TEXT'); } catch { /* already exists */ }
  try { db.exec('ALTER TABLE files ADD COLUMN discovered_at TEXT'); } catch { /* already exists */ }
  try { db.exec('ALTER TABLE files ADD COLUMN last_seen_at TEXT'); } catch { /* already exists */ }
  // Backward-compat: null out any 16-char truncated SHA-256 hashes written by the old fileChecksum()
  // so they are treated as unknown and rehashed on next access rather than silently mismatching
  try {
    db.exec(`
      UPDATE files    SET checksum = NULL WHERE checksum IS NOT NULL AND length(checksum) = 16 AND checksum GLOB '[0-9a-f]*';
      UPDATE versions SET checksum = NULL WHERE checksum IS NOT NULL AND length(checksum) = 16 AND checksum GLOB '[0-9a-f]*';
      UPDATE bounce_candidates SET checksum = NULL WHERE checksum IS NOT NULL AND length(checksum) = 16 AND checksum GLOB '[0-9a-f]*';
    `);
  } catch { /* tables may not exist in edge-case fresh DBs */ }
  // Unique constraint on file_path so the same file can't produce duplicate candidates
  try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_bounce_candidates_path ON bounce_candidates(file_path)'); } catch { /* already exists */ }
  db.exec('DROP INDEX IF EXISTS idx_versions_project_checksum');
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_native_versions_checksum ON versions(project_id, checksum) WHERE checksum IS NOT NULL AND version_type = 'project'");
  // P3-2c: account-scope Project Link cache rows to their owning account (server
  // Privy DID). Nullable + additive: existing rows stay account_id=NULL (legacy,
  // ownership-unknown), never destructively deleted or auto-assigned.
  // (The links.account_id migration deliberately lives with the CREATE TABLE
  // links statement further down — running it here, before that table exists,
  // is what broke fresh installs.)

  // Allow standalone files (no project) — SQLite doesn't support ALTER COLUMN so we
  // must recreate the table to drop the NOT NULL on project_id.
  // Check if project_id still has a NOT NULL constraint by inspecting table_info.
  const filesCols = db.prepare("PRAGMA table_info(files)").all() as Array<{ name: string; notnull: number }>;
  const projectIdCol = filesCols.find(c => c.name === 'project_id');
  if (projectIdCol && projectIdCol.notnull === 1) {
    // Rebuild files table without NOT NULL on project_id
    db.pragma('foreign_keys = OFF');
    db.exec(`
      BEGIN;
      CREATE TABLE IF NOT EXISTS files_new (
        id TEXT PRIMARY KEY,
        project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
        file_path TEXT NOT NULL,
        file_name TEXT NOT NULL,
        file_type TEXT NOT NULL,
        file_size INTEGER DEFAULT 0,
        sync_status TEXT DEFAULT 'pending',
        cloud_url TEXT,
        checksum TEXT,
        bpm INTEGER,
        key_note TEXT,
        duration REAL,
        role TEXT DEFAULT 'unknown',
        created_at TEXT NOT NULL,
        modified_at TEXT NOT NULL
      );
      INSERT INTO files_new SELECT id, project_id, file_path, file_name, file_type, file_size,
        sync_status, cloud_url, checksum, bpm, key_note, duration, role, created_at, modified_at
        FROM files;
      DROP TABLE files;
      ALTER TABLE files_new RENAME TO files;
      COMMIT;
    `);
    db.pragma('foreign_keys = ON');
  }
  // Indexes are created after CREATE TABLE (moved below) so they work on fresh DBs too

  // ── Phase 1: Project Association Engine columns ──────────────────────────
  try { db.exec("ALTER TABLE files ADD COLUMN classifier_role TEXT DEFAULT 'misc'"); } catch { /* already exists */ }
  try { db.exec('ALTER TABLE files ADD COLUMN classifier_confidence REAL DEFAULT 0.0'); } catch { /* already exists */ }
  try { db.exec('ALTER TABLE files ADD COLUMN name_tokens TEXT'); } catch { /* already exists */ }
  try { db.exec('ALTER TABLE files ADD COLUMN audio_fingerprint TEXT'); } catch { /* already exists */ }
  try { db.exec('ALTER TABLE files ADD COLUMN classification_version INTEGER DEFAULT 0'); } catch { /* already exists */ }
  try { db.exec('ALTER TABLE projects ADD COLUMN share_url TEXT'); } catch { /* already exists */ }
  try { db.exec('ALTER TABLE projects ADD COLUMN tracking_id TEXT'); } catch { /* already exists */ }
  // Cloud asset_id for the project's own DAW file (.als/.ptx/etc) — lets
  // Project Link manifests reference a real downloadable asset for it,
  // instead of the non-downloadable cloud_version_id fingerprint.
  try { db.exec('ALTER TABLE projects ADD COLUMN project_asset_id TEXT'); } catch { /* already exists */ }
  try { db.exec('ALTER TABLE projects ADD COLUMN project_asset_checksum TEXT'); } catch { /* already exists */ }

  // Local registry of links this desktop created (Links page, Phase C).
  // Purely additive; the server remains authoritative for permissions and
  // resolution — this table exists so the creator can see, label, duplicate
  // and revoke their links without a server list endpoint. Analytics columns
  // intentionally absent until the canonical-link server layer lands.
  db.exec(`
    CREATE TABLE IF NOT EXISTS links (
      tracking_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('listen', 'project')),
      project_id TEXT,
      asset_id TEXT,
      version_id TEXT,
      url TEXT NOT NULL,
      label TEXT,
      allow_download INTEGER DEFAULT 1,
      collaborator_mode TEXT,
      expires_at TEXT,
      created_at TEXT NOT NULL,
      revoked_at TEXT,
      -- P3-2c account scoping. This MUST be part of the CREATE, not only the
      -- ALTER below: on a fresh database the ALTER ran before this table
      -- existed, failed with "no such table: links", and was swallowed by its
      -- catch — so brand-new installs got a links table with no account_id and
      -- every insertLink() threw "table links has no column named account_id".
      -- Existing machines were unaffected (their links table predates the
      -- ALTER), which is exactly why it went unnoticed.
      account_id TEXT
    )
  `);
  // Legacy databases whose links table was created before account_id existed.
  // Runs AFTER the CREATE so it is a no-op on fresh DBs instead of a silent
  // failure before them.
  try { db.exec('ALTER TABLE links ADD COLUMN account_id TEXT'); } catch { /* already exists */ }
  // Backfill: legacy listen links recorded only as projects.share_url/tracking_id.
  try {
    db.exec(`
      INSERT OR IGNORE INTO links (tracking_id, kind, project_id, url, created_at)
      SELECT tracking_id, 'listen', id, share_url, COALESCE(modified_at, created_at)
      FROM projects
      WHERE tracking_id IS NOT NULL AND share_url IS NOT NULL
    `);
  } catch { /* backfill is best-effort */ }

  // ── Restored projects — recipient-side Project Link restore tracking ─────
  // Stores every project that was received via a Project Link share.
  // Never overwrites the owner's original version — collaboration is one-way
  // at this stage (collaborator publishes a NEW version, not into owner's branch).
  db.exec(`
    CREATE TABLE IF NOT EXISTS checkout_pins (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      file_id TEXT PRIMARY KEY,
      file_path TEXT NOT NULL UNIQUE,
      original TEXT NOT NULL,
      account TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS restored_projects (
      id                    TEXT PRIMARY KEY,
      source_project_id     TEXT NOT NULL,
      source_version_id     TEXT NOT NULL,
      share_id              TEXT NOT NULL,
      owner_user_id         TEXT,
      local_checkout_id     TEXT,
      collaborator_permission TEXT NOT NULL DEFAULT 'view',
      parent_version_id     TEXT,
      local_project_path    TEXT NOT NULL,
      project_name          TEXT NOT NULL,
      daw_type              TEXT,
      file_count            INTEGER DEFAULT 0,
      total_size            INTEGER DEFAULT 0,
      sha256_manifest       TEXT,
      restored_at           TEXT NOT NULL,
      last_opened_at        TEXT
    )
  `);

  // ── Project Brain: durable, attributed, append-only memory ──────────────
  // Every column is declared in the CREATE rather than bolted on by a later
  // ALTER: the links.account_id bug (an ALTER that ran before its CREATE,
  // failed silently on fresh installs, and left the column missing) came from
  // exactly that pattern.
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_facts (
      id             TEXT PRIMARY KEY,
      -- NULL project_id = GLOBAL memory, not tied to one project. This is what
      -- lets the legacy app-wide memory:* store live here instead of in a
      -- second system. A NULL foreign key is not checked by SQLite, so the
      -- CASCADE still applies to project-scoped rows only.
      project_id     TEXT REFERENCES projects(id) ON DELETE CASCADE,
      key            TEXT NOT NULL,
      value          TEXT NOT NULL,
      -- 'derived' (recomputable from the index) or 'stated' (an assertion)
      kind           TEXT NOT NULL DEFAULT 'derived',
      source_origin  TEXT NOT NULL,
      source_producer TEXT NOT NULL,
      observed_at    TEXT NOT NULL,
      -- Free-form classification carried over from the legacy memory store
      -- ('note', 'context', …). Provenance lives in source_*; this is what the
      -- user called it, which is a different thing.
      category       TEXT,
      -- NULL = currently believed. Writes supersede rather than overwrite so
      -- "what did we believe, and why did it change?" stays answerable.
      superseded_at  TEXT
    )
  `);
  // ── project_facts migrations ────────────────────────────────────────────
  // Legacy databases created project_id as NOT NULL. SQLite cannot ALTER a
  // column, so the table is rebuilt — the same approach the files table uses
  // to drop its own NOT NULL. Guarded by table_info so it runs at most once.
  try {
    const factCols = db.prepare("PRAGMA table_info(project_facts)").all() as Array<{ name: string; notnull: number }>;
    if (factCols.length) {
      const pid = factCols.find((c) => c.name === 'project_id');
      const hasCategory = factCols.some((c) => c.name === 'category');
      if (!hasCategory) {
        try { db.exec('ALTER TABLE project_facts ADD COLUMN category TEXT'); } catch { /* already exists */ }
      }
      if (pid && pid.notnull === 1) {
        db.pragma('foreign_keys = OFF');
        db.exec(`
          BEGIN;
          CREATE TABLE IF NOT EXISTS project_facts_new (
            id             TEXT PRIMARY KEY,
            project_id     TEXT REFERENCES projects(id) ON DELETE CASCADE,
            key            TEXT NOT NULL,
            value          TEXT NOT NULL,
            kind           TEXT NOT NULL DEFAULT 'derived',
            source_origin  TEXT NOT NULL,
            source_producer TEXT NOT NULL,
            observed_at    TEXT NOT NULL,
            category       TEXT,
            superseded_at  TEXT
          );
          INSERT INTO project_facts_new
            SELECT id, project_id, key, value, kind, source_origin, source_producer,
                   observed_at, category, superseded_at
            FROM project_facts;
          DROP TABLE project_facts;
          ALTER TABLE project_facts_new RENAME TO project_facts;
          COMMIT;
        `);
        db.pragma('foreign_keys = ON');
      }
    }
  } catch { /* leave the existing table alone rather than risk its contents */ }

  // One believed fact per (scope, key); history stays queryable because
  // superseded rows have a non-NULL superseded_at and fall out of the index.
  //
  // COALESCE, not a plain UNIQUE(project_id, key): SQLite treats NULLs as
  // DISTINCT in a unique index, so global rows (project_id IS NULL) would NOT
  // be deduped and every write of the same key would pile up a new row.
  try { db.exec('DROP INDEX IF EXISTS idx_project_facts_believed'); } catch { /* fine */ }
  try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_project_facts_scope_key ON project_facts(COALESCE(project_id, ''), key) WHERE superseded_at IS NULL"); } catch { /* already exists */ }
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_project_facts_project ON project_facts(project_id)'); } catch { /* already exists */ }

  // ── Phase 1: Association tables ─────────────────────────────────────────
  db.exec(`
    CREATE TABLE IF NOT EXISTS asset_associations (
      id              TEXT PRIMARY KEY,
      source_file_id  TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      target_file_id  TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      relationship    TEXT NOT NULL
                        CHECK(relationship IN (
                          'same_project','stem_of','version_of',
                          'exported_from','duplicate_of','reference_for'
                        )),
      confidence      REAL NOT NULL DEFAULT 0.0,
      confirmed_by    TEXT CHECK(confirmed_by IN ('auto','user','undo')),
      confirmed_at    INTEGER,
      created_at      INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE TABLE IF NOT EXISTS association_queue (
      id                    TEXT PRIMARY KEY,
      file_ids              TEXT NOT NULL,
      suggested_project_id  TEXT,
      relationship          TEXT NOT NULL,
      confidence            REAL NOT NULL DEFAULT 0.0,
      signals               TEXT NOT NULL DEFAULT '{}',
      status                TEXT NOT NULL DEFAULT 'pending'
                              CHECK(status IN ('pending','confirmed','rejected','deferred')),
      shown_at              INTEGER,
      resolved_at           INTEGER,
      created_at            INTEGER NOT NULL DEFAULT (unixepoch())
    );
  `);

  try { db.exec('CREATE INDEX IF NOT EXISTS idx_asset_assoc_source ON asset_associations(source_file_id)'); } catch {}
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_asset_assoc_target ON asset_associations(target_file_id)'); } catch {}
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_assoc_queue_status ON association_queue(status)'); } catch {}

  // Indexes — run after CREATE TABLE so fresh DBs and existing DBs both get them
  try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_files_path ON files(file_path)'); } catch { /* already exists */ }
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_files_project ON files(project_id)'); } catch {}
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_files_modified ON files(modified_at DESC)'); } catch {}
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_files_sync ON files(sync_status)'); } catch {}
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_sync_queue_status ON sync_queue(status)'); } catch {}
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_sync_queue_file ON sync_queue(file_id, type, project_id, status)'); } catch {}
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_activity_created ON activity_log(created_at DESC)'); } catch {}

  // ── Startup maintenance ───────────────────────────────────────────────────────
  // Keeps the WAL small so cold-start recovery stays fast.
  // Rules designed to be crash-safe:
  //  1. Crash recovery (reset 'uploading'/'starting' → 'pending') runs FIRST so no
  //     active work exists in terminal states before we prune.
  //  2. We only delete TERMINAL rows (completed, cancelled) — never pending/uploading/
  //     retrying/confirming rows that represent real work.
  //  3. VACUUM only runs when the page-count drops meaningfully (>20% reduction
  //     available), avoiding the full-file-rewrite cost on every startup.
  //  4. A WAL checkpoint is issued instead of VACUUM when the WAL is large but the
  //     DB itself is not bloated.
  //
  // Thresholds (documented):
  //   SYNC_QUEUE_TERMINAL_KEEP  – keep this many recent completed/cancelled rows
  //   ACTIVITY_LOG_KEEP         – keep this many recent activity entries
  //   VACUUM_MIN_PAGES_FREED    – only VACUUM when this many pages can be reclaimed

  const SYNC_QUEUE_TERMINAL_KEEP = 2_000;
  const ACTIVITY_LOG_KEEP        = 5_000;
  const VACUUM_MIN_PAGES_FREED   = 500; // ~2MB at 4KB page size

  // Step 1: crash recovery — reset jobs stuck in transient states from a prior crash
  try {
    db.exec(`
      UPDATE sync_queue
      SET status = 'pending', started_at = NULL
      WHERE status IN ('uploading', 'starting')
    `);
  } catch { /* table not yet created on very first run */ }

  // Step 2: prune only TERMINAL sync_queue rows
  let syncPruned = 0;
  try {
    const terminalCount = (db.prepare(
      "SELECT COUNT(*) as c FROM sync_queue WHERE status IN ('completed','cancelled')"
    ).get() as { c: number }).c;

    if (terminalCount > SYNC_QUEUE_TERMINAL_KEEP) {
      const toDelete = terminalCount - SYNC_QUEUE_TERMINAL_KEEP;
      const result = db.prepare(`
        DELETE FROM sync_queue
        WHERE id IN (
          SELECT id FROM sync_queue
          WHERE status IN ('completed','cancelled')
          ORDER BY created_at ASC
          LIMIT ?
        )
      `).run(toDelete);
      syncPruned = result.changes;
    }
  } catch { /* table may not exist on first migration */ }

  // Step 3: prune old activity_log rows (all are terminal by definition)
  let actPruned = 0;
  try {
    const alCount = (db.prepare('SELECT COUNT(*) as c FROM activity_log').get() as { c: number }).c;
    if (alCount > ACTIVITY_LOG_KEEP) {
      const toDelete = alCount - ACTIVITY_LOG_KEEP;
      const result = db.prepare(`
        DELETE FROM activity_log
        WHERE id IN (
          SELECT id FROM activity_log
          ORDER BY created_at ASC
          LIMIT ?
        )
      `).run(toDelete);
      actPruned = result.changes;
    }
  } catch {}

  // Step 4: WAL checkpoint (non-blocking PASSIVE mode) — returns WAL pages to the DB file
  // This is cheap and should run whenever we've done any writes above.
  if (syncPruned > 0 || actPruned > 0) {
    try { db.pragma('wal_checkpoint(PASSIVE)'); } catch {}
  }

  // Step 5: VACUUM only when meaningful space can be reclaimed
  // Check freelist_count (pages already freed inside the DB file) to decide.
  try {
    const freelistPages = (db.pragma('freelist_count') as Array<{ freelist_count: number }>)[0]?.freelist_count ?? 0;
    if (freelistPages >= VACUUM_MIN_PAGES_FREED) {
      db.exec('VACUUM');
    }
  } catch {}

  // Log maintenance results (visible in main.log for support)
  if (syncPruned > 0 || actPruned > 0) {
    console.info(
      `[db] startup maintenance: pruned ${syncPruned} terminal sync_queue rows,` +
      ` ${actPruned} activity_log rows`
    );
  }

  // Both project and standalone upserts can replace a path. Retire only
  // columns still equal to this revision's automatic values, not later edits.
  instance.exec(`
    CREATE TABLE IF NOT EXISTS inferred_audio_fields (
      file_id TEXT PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
      checksum TEXT NOT NULL, inferred_bpm REAL, inferred_key TEXT, inferred_duration REAL
    );
    DROP TRIGGER IF EXISTS expire_audio_facts;
    CREATE TRIGGER expire_audio_facts AFTER UPDATE OF checksum ON files
    WHEN OLD.checksum IS NOT NEW.checksum
    BEGIN
      UPDATE files SET
        bpm = CASE WHEN bpm = a.inferred_bpm THEN NULL ELSE bpm END,
        key_note = CASE WHEN key_note = a.inferred_key THEN NULL ELSE key_note END,
        duration = CASE WHEN duration = a.inferred_duration THEN NULL ELSE duration END
      FROM inferred_audio_fields AS a
      WHERE files.id = NEW.id AND a.file_id = NEW.id AND a.checksum = OLD.checksum;
      DELETE FROM inferred_audio_fields WHERE file_id = NEW.id AND checksum = OLD.checksum;
      DELETE FROM audio_facts WHERE file_id = NEW.id AND checksum = OLD.checksum;
    END;
  `);
  db = instance;
  return instance;
}

/** Returns queue counts by status — used by diagnostics page and maintenance tests. */
export function getSyncQueueCounts(): Record<string, number> {
  const rows = db.prepare(
    'SELECT status, COUNT(*) as c FROM sync_queue GROUP BY status'
  ).all() as Array<{ status: string; c: number }>;
  const result: Record<string, number> = {};
  for (const r of rows) result[r.status] = r.c;
  return result;
}

// ── Projects ──────────────────────────────────────────────────────────────────

export function upsertProject(project: {
  id: string;
  project_name: string;
  file_path: string;
  daw_type: string;
  file_size: number;
  created_at: string;
  modified_at: string;
}) {
  // Only reset sync_status to 'pending' when file_size or modified_at changed,
  // so fresh-launch re-discovery doesn't flip all synced projects back to pending.
  const stmt = db.prepare(`
    INSERT INTO projects (id, project_name, file_path, daw_type, file_size, created_at, modified_at)
    VALUES (@id, @project_name, @file_path, @daw_type, @file_size, @created_at, @modified_at)
    ON CONFLICT(file_path) DO UPDATE SET
      project_name = excluded.project_name,
      file_size = excluded.file_size,
      modified_at = excluded.modified_at,
      sync_status = CASE
        WHEN excluded.file_size != projects.file_size OR excluded.modified_at != projects.modified_at
        THEN 'pending'
        ELSE projects.sync_status
      END
  `);
  stmt.run(project);
}

export function getProjects() {
  return db.prepare('SELECT * FROM projects ORDER BY modified_at DESC').all();
}

export function hasLocalProjectPath(filePath: string): boolean {
  return !!db.prepare("SELECT 1 FROM projects WHERE file_path = ? AND sync_status <> 'missing'").get(filePath);
}

export function getProjectById(id: string) {
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
}

export function getProjectShareExclusions(projectId: string): string[] {
  const row = db.prepare('SELECT share_excluded_file_ids FROM projects WHERE id = ?')
    .get(projectId) as { share_excluded_file_ids: string } | undefined;
  return row ? JSON.parse(row.share_excluded_file_ids) : [];
}

export function setProjectShareExclusion(projectId: string, fileId: string, excluded: boolean): string[] {
  return db.transaction(() => {
    if (!db.prepare('SELECT 1 FROM files WHERE id = ? AND project_id = ?').get(fileId, projectId)) {
      throw new Error('File is not part of this project.');
    }
    const ids = new Set(getProjectShareExclusions(projectId));
    if (excluded) ids.add(fileId);
    else ids.delete(fileId);
    const next = [...ids];
    db.prepare('UPDATE projects SET share_excluded_file_ids = ? WHERE id = ?')
      .run(JSON.stringify(next), projectId);
    return next;
  })();
}

export function updateProjectSyncStatus(
  id: string,
  status: string,
  cloudId?: string,
  cloudVersionId?: string
) {
  db.prepare(`
    UPDATE projects SET sync_status = ?, cloud_id = ?, cloud_version_id = ?, last_synced_at = CASE WHEN ? = 'synced' THEN ? ELSE last_synced_at END WHERE id = ?
  `).run(status, cloudId ?? null, cloudVersionId ?? null, status, new Date().toISOString(), id);
}

export function updateProjectShareInfo(id: string, shareUrl: string | null, trackingId: string | null) {
  db.prepare('UPDATE projects SET share_url = ?, tracking_id = ? WHERE id = ?').run(shareUrl, trackingId, id);
}

// ── Links registry (Phase C) ─────────────────────────────────────────────────

export interface LinkRecord {
  tracking_id: string;
  kind: 'listen' | 'project';
  project_id: string | null;
  asset_id: string | null;
  version_id: string | null;
  url: string;
  label: string | null;
  allow_download: number;
  collaborator_mode: string | null;
  expires_at: string | null;
  created_at: string;
  revoked_at: string | null;
  /** Owning account (server Privy DID); NULL = legacy/ownership-unknown. */
  account_id: string | null;
}

/** Records (or refreshes — server may return a reused link) a created link. */
export function recordLink(link: {
  tracking_id: string;
  kind: 'listen' | 'project';
  project_id?: string | null;
  asset_id?: string | null;
  version_id?: string | null;
  url: string;
  label?: string | null;
  allow_download?: boolean;
  collaborator_mode?: string | null;
  expires_at?: string | null;
  /** Owning account (server Privy DID) — stamped on server-confirmed creates. */
  account_id?: string | null;
}) {
  db.prepare(`
    INSERT INTO links (tracking_id, kind, project_id, asset_id, version_id, url, label, allow_download, collaborator_mode, expires_at, created_at, account_id)
    VALUES (@tracking_id, @kind, @project_id, @asset_id, @version_id, @url, @label, @allow_download, @collaborator_mode, @expires_at, @created_at, @account_id)
    ON CONFLICT(tracking_id) DO UPDATE SET
      url = excluded.url,
      allow_download = excluded.allow_download,
      collaborator_mode = excluded.collaborator_mode,
      expires_at = excluded.expires_at,
      account_id = COALESCE(excluded.account_id, links.account_id),
      revoked_at = NULL
  `).run({
    tracking_id: link.tracking_id,
    kind: link.kind,
    project_id: link.project_id ?? null,
    asset_id: link.asset_id ?? null,
    version_id: link.version_id ?? null,
    url: link.url,
    label: link.label ?? null,
    allow_download: link.allow_download === false ? 0 : 1,
    collaborator_mode: link.collaborator_mode ?? null,
    expires_at: link.expires_at ?? null,
    created_at: new Date().toISOString(),
    account_id: link.account_id ?? null,
  });
}

/** All locally-known links, newest first, with the project's display name. */
export function getLinks(): Array<LinkRecord & { project_name: string | null }> {
  return db.prepare(`
    SELECT l.*, p.project_name
    FROM links l LEFT JOIN projects p ON p.id = l.project_id
    ORDER BY l.created_at DESC
  `).all() as Array<LinkRecord & { project_name: string | null }>;
}

/**
 * Links owned by the active account (account_id = ?). Legacy rows with a NULL
 * account_id are EXCLUDED here — they are ownership-unknown and never leak into
 * an account's scoped view (fetch them separately via getLegacyUnscopedLinks).
 */
export function getLinksForAccount(accountId: string): Array<LinkRecord & { project_name: string | null }> {
  return db.prepare(`
    SELECT l.*, p.project_name
    FROM links l LEFT JOIN projects p ON p.id = l.project_id
    WHERE l.account_id = ?
    ORDER BY l.created_at DESC
  `).all(accountId) as Array<LinkRecord & { project_name: string | null }>;
}

/** Legacy rows with no owning account — preserved, segregated, ownership-unknown. */
export function getLegacyUnscopedLinks(): Array<LinkRecord & { project_name: string | null }> {
  return db.prepare(`
    SELECT l.*, p.project_name
    FROM links l LEFT JOIN projects p ON p.id = l.project_id
    WHERE l.account_id IS NULL
    ORDER BY l.created_at DESC
  `).all() as Array<LinkRecord & { project_name: string | null }>;
}

/**
 * Apply an authoritative server record to the local cache row (P3-2c
 * reconciliation). Stamps the owning account and syncs revoked/expiry state.
 * Only ever moves a row toward server truth; never fabricates one. Scoped to the
 * owning account so a stale/foreign record cannot rewrite another account's row.
 */
export function applyAuthoritativeLink(rec: {
  tracking_id: string;
  account_id: string;
  project_version_id: string | null;
  revoked: boolean;
  expires_at: string | null;
}): void {
  db.prepare(`
    UPDATE links
       SET account_id = @account_id,
           version_id = COALESCE(@version_id, version_id),
           expires_at = @expires_at,
           revoked_at = CASE WHEN @revoked = 1 THEN COALESCE(revoked_at, @now) ELSE revoked_at END
     WHERE tracking_id = @tracking_id
       AND (account_id IS NULL OR account_id = @account_id)
  `).run({
    tracking_id: rec.tracking_id,
    account_id: rec.account_id,
    version_id: rec.project_version_id,
    expires_at: rec.expires_at,
    revoked: rec.revoked ? 1 : 0,
    now: new Date().toISOString(),
  });
}

/** Mark a revoke confirmed by the server, scoped to the owning account. */
export function markLinkRevokedForAccount(trackingId: string, accountId: string): void {
  db.prepare('UPDATE links SET revoked_at = ? WHERE tracking_id = ? AND account_id = ? AND revoked_at IS NULL')
    .run(new Date().toISOString(), trackingId, accountId);
}

export function renameLink(trackingId: string, label: string | null): boolean {
  return db.prepare('UPDATE links SET label = ? WHERE tracking_id = ?').run(label, trackingId).changes > 0;
}

export function markLinkRevoked(trackingId: string) {
  db.prepare('UPDATE links SET revoked_at = ? WHERE tracking_id = ? AND revoked_at IS NULL')
    .run(new Date().toISOString(), trackingId);
}

export function getLinkByTrackingId(trackingId: string): LinkRecord | undefined {
  return db.prepare('SELECT * FROM links WHERE tracking_id = ?').get(trackingId) as LinkRecord | undefined;
}

export function updateProjectAsset(id: string, assetId: string, checksum: string | null) {
  db.prepare('UPDATE projects SET project_asset_id = ?, project_asset_checksum = ? WHERE id = ?')
    .run(assetId, checksum, id);
}

// ── Files ─────────────────────────────────────────────────────────────────────

function isLocalFile(filePath: string): boolean {
  try { return statSync(filePath).isFile(); }
  catch { return false; }
}

export function upsertStandaloneFile(file: {
  id: string;
  file_path: string;
  file_name: string;
  file_type: string;
  file_size: number;
  checksum?: string;
  bpm?: number | null;
  key_note?: string | null;
  duration?: number | null;
  role?: string | null;
  created_at: string;
  modified_at: string;
}) {
  // Check if this exact path already exists
  const existing = db.prepare('SELECT id FROM files WHERE file_path = ?').get(file.file_path) as { id: string } | undefined;
  if (existing) {
    // Only flip sync_status back to 'pending' when the file actually changed.
    db.prepare(`
      UPDATE files SET
        file_size = ?, checksum = ?,
        bpm = COALESCE(?, bpm), key_note = COALESCE(?, key_note),
        duration = COALESCE(?, duration), role = COALESCE(?, role),
        modified_at = ?,
        -- Observed again: refresh last_seen_at, but NEVER touch discovered_at.
        -- A rescan must not make a long-known file look newly found.
        last_seen_at = ?,
        local_status = 'present',
        sync_status = CASE
          WHEN local_status = 'missing' AND sync_status = 'synced' AND NULLIF(cloud_asset_id, '') IS NOT NULL
            AND checksum = NULLIF(?, '') THEN 'synced'
          WHEN local_status = 'missing' OR ? != file_size OR ? != modified_at THEN 'pending'
          ELSE sync_status
        END
      WHERE id = ? AND (local_status IS NOT 'missing' OR ?)
    `).run(
      file.file_size, file.checksum ?? null,
      file.bpm ?? null, file.key_note ?? null,
      file.duration ?? null, file.role ?? 'unknown',
      file.modified_at,
      file.modified_at,
      file.checksum ?? null, file.file_size, file.modified_at,
      existing.id, Number(isLocalFile(file.file_path))
    );
    return existing.id;
  }
  db.prepare(`
    INSERT INTO files (id, project_id, file_path, file_name, file_type, file_size, checksum, bpm, key_note, duration, role, created_at, modified_at, discovered_at, last_seen_at)
    VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    file.id, file.file_path, file.file_name, file.file_type, file.file_size,
    file.checksum ?? null, file.bpm ?? null, file.key_note ?? null,
    file.duration ?? null, file.role ?? 'unknown',
    file.created_at, file.modified_at,
    // First time Wavi has ever seen this path.
    file.modified_at, file.modified_at
  );
  return file.id;
}

export function upsertFile(file: {
  id: string;
  project_id: string;
  file_path: string;
  file_name: string;
  file_type: string;
  file_size: number;
  checksum?: string;
  bpm?: number | null;
  key_note?: string | null;
  duration?: number | null;
  role?: string | null;
  created_at: string;
  modified_at: string;
}) {
  db.prepare(`
    INSERT INTO files (id, project_id, file_path, file_name, file_type, file_size, checksum, bpm, key_note, duration, role, created_at, modified_at, discovered_at, last_seen_at)
    VALUES (@id, @project_id, @file_path, @file_name, @file_type, @file_size, @checksum, @bpm, @key_note, @duration, @role, @created_at, @modified_at, @modified_at, @modified_at)
    ON CONFLICT(file_path) DO UPDATE SET
      -- Observed again. discovered_at is COALESCEd, never overwritten: the
      -- first sighting is a historical fact, and a rescan re-running this
      -- upsert must not rewrite it.
      discovered_at = COALESCE(files.discovered_at, excluded.discovered_at),
      last_seen_at = excluded.last_seen_at,
      project_id = COALESCE(files.project_id, excluded.project_id),
      cloud_url = CASE WHEN files.project_id IS NULL THEN NULL ELSE files.cloud_url END,
      cloud_asset_id = CASE WHEN files.project_id IS NULL THEN NULL ELSE files.cloud_asset_id END,
      file_size = excluded.file_size,
      checksum = excluded.checksum,
      bpm = COALESCE(excluded.bpm, files.bpm),
      key_note = COALESCE(excluded.key_note, files.key_note),
      duration = COALESCE(excluded.duration, files.duration),
      role = COALESCE(excluded.role, files.role),
      modified_at = excluded.modified_at,
      local_status = 'present',
      sync_status = CASE
        WHEN files.project_id IS NULL THEN 'pending'
        WHEN files.local_status = 'missing' AND files.sync_status = 'synced' AND NULLIF(files.cloud_asset_id, '') IS NOT NULL
          AND files.checksum = NULLIF(excluded.checksum, '') THEN 'synced'
        WHEN files.local_status = 'missing' OR excluded.checksum IS NOT files.checksum OR excluded.file_size != files.file_size OR excluded.modified_at != files.modified_at
        THEN 'pending'
        ELSE files.sync_status
      END
    WHERE files.local_status IS NOT 'missing' OR @observed_on_disk
  `).run({ bpm: null, key_note: null, duration: null, role: 'unknown', ...file, observed_on_disk: Number(isLocalFile(file.file_path)) });
}

export function getFilesByProject(projectId: string) {
  return db.prepare('SELECT * FROM files WHERE project_id = ? ORDER BY file_type, file_name').all(projectId);
}

/**
 * Find the project whose file lives directly inside `dir` (not in a subdirectory of it).
 * Used by the watcher to look up projects from the DB when projectMap misses.
 */
export function findProjectForDirectory(dir: string): { id: string; file_path: string } | undefined {
  const rows = db.prepare('SELECT id, file_path FROM projects').all() as { id: string; file_path: string }[];
  return rows.find(r => path.dirname(r.file_path) === dir);
}

/**
 * Associate every file currently in `dir` (or its subdirectories) that has no
 * project_id with the given project.  Never touches files already claimed by
 * another project.  Returns the number of rows updated.
 */
export function associateUnclaimedFilesInDirectory(projectId: string, dir: string): number {
  const prefix = (dir + path.sep).replace(/[\\%_]/g, '\\$&');
  const rows = db.prepare(
    "SELECT id, file_path FROM files WHERE project_id IS NULL AND (file_path = ? OR file_path LIKE ? ESCAPE '\\')"
  ).all(dir, prefix + '%') as { id: string; file_path: string }[];

  if (rows.length === 0) return 0;

  const update = db.prepare(
    "UPDATE files SET project_id = ?, sync_status = 'pending', cloud_asset_id = NULL, cloud_url = NULL WHERE id = ? AND project_id IS NULL"
  );
  const tx = db.transaction(() => {
    let count = 0;
    for (const row of rows) {
      const info = update.run(projectId, row.id);
      count += info.changes;
    }
    return count;
  });
  return tx() as number;
}

export function getFileById(id: string) {
  return db.prepare('SELECT * FROM files WHERE id = ?').get(id);
}

export function getFileByPath(filePath: string): {
  id: string; checksum: string | null; bpm: number | null; key_note: string | null; duration: number | null; role: string | null;
} | undefined {
  return db.prepare('SELECT id, checksum, bpm, key_note, duration, role FROM files WHERE file_path = ?').get(filePath) as ReturnType<typeof getFileByPath>;
}

export function updateImportedAudioMetadata(id: string, checksum: string, bpm: number | null,
  key: string | null, duration: number | null, facts?: import('./audioFacts').AudioFacts): boolean {
  return db.transaction(() => {
    // Sync can fill columns before a worker supplies its full evidence bundle.
    // Record just what this operation actually fills, never pre-existing values.
    db.prepare(`
      INSERT INTO inferred_audio_fields (file_id, checksum, inferred_bpm, inferred_key, inferred_duration)
      SELECT id, checksum, CASE WHEN bpm IS NULL THEN ? END,
        CASE WHEN key_note IS NULL THEN ? END, CASE WHEN duration IS NULL THEN ? END
      FROM files WHERE id = ? AND checksum = ? AND local_status IS NOT 'missing'
      ON CONFLICT(file_id) DO UPDATE SET
        inferred_bpm = COALESCE(excluded.inferred_bpm, inferred_bpm),
        inferred_key = COALESCE(excluded.inferred_key, inferred_key),
        inferred_duration = COALESCE(excluded.inferred_duration, inferred_duration)
    `).run(bpm, key, duration, id, checksum);
    const updated = db.prepare(`
      UPDATE files SET bpm = COALESCE(bpm, ?), key_note = COALESCE(key_note, ?), duration = COALESCE(duration, ?)
      WHERE id = ? AND checksum = ? AND local_status IS NOT 'missing'
    `).run(bpm, key, duration, id, checksum).changes > 0;
    if (updated && facts) {
      db.prepare('INSERT OR REPLACE INTO audio_facts (file_id, checksum, facts) VALUES (?, ?, ?)')
        .run(id, checksum, JSON.stringify(facts));
    }
    return updated;
  })();
}

export function getAudioFacts(id: string): import('./audioFacts').AudioFacts | undefined {
  const row = db.prepare(`
    SELECT facts FROM audio_facts a JOIN files f ON f.id = a.file_id AND f.checksum = a.checksum
    WHERE f.id = ? AND f.local_status IS NOT 'missing'
  `).get(id) as { facts: string } | undefined;
  return row && JSON.parse(row.facts);
}

export function getAllFiles(limit = 500, offset = 0) {
  return db.prepare(`
    SELECT f.*, p.project_name, p.daw_type
    FROM files f
    LEFT JOIN projects p ON f.project_id = p.id
    ORDER BY f.modified_at DESC
    LIMIT ? OFFSET ?
  `).all(limit, offset);
}

/**
 * The producer's indexed audio across the whole library, for Sample Scout.
 * Read-only. Capped so a huge library cannot stall the main process; newest first.
 */
export function getSampleLibraryFiles(limit = 20_000) {
  return db.prepare(`
    SELECT id, file_path, file_name, file_type, bpm, key_note, duration, role, project_id, checksum, local_status
    FROM files
    WHERE local_status IS NOT 'missing'
    ORDER BY modified_at DESC
    LIMIT ?
  `).all(limit) as Array<{
    id: string; file_path: string; file_name: string; file_type: string | null; bpm: number | null; key_note: string | null;
    duration: number | null; role: string | null; project_id: string | null; checksum: string | null; local_status: string | null;
  }>;
}

export function searchFiles(query: string, limit = 100) {
  const like = `%${query}%`;
  return db.prepare(`
    SELECT f.*, p.project_name, p.daw_type
    FROM files f
    LEFT JOIN projects p ON f.project_id = p.id
    WHERE f.file_name LIKE ? OR f.role LIKE ? OR p.project_name LIKE ?
    ORDER BY f.modified_at DESC
    LIMIT ?
  `).all(like, like, like, limit);
}

export function getFileStats() {
  const total = db.prepare('SELECT COUNT(*) as count FROM files').get() as { count: number };
  const byType = db.prepare('SELECT file_type, COUNT(*) as count FROM files GROUP BY file_type ORDER BY count DESC').all();
  const byRole = db.prepare('SELECT role, COUNT(*) as count FROM files GROUP BY role ORDER BY count DESC').all();
  const totalSize = db.prepare('SELECT SUM(file_size) as total FROM files').get() as { total: number };
  const synced = db.prepare("SELECT COUNT(*) as count FROM files WHERE sync_status = 'synced'").get() as { count: number };
  return {
    totalFiles: total.count,
    totalSize: totalSize.total || 0,
    syncedFiles: synced.count,
    byType,
    byRole,
  };
}

export function updateFileSyncStatus(id: string, status: string, cloudUrl?: string, cloudAssetId?: string, uploaded?: {
  checksum: string; size: number; modifiedAt: string; bpm: number | null; keyNote: string | null; duration: number | null;
}) {
  if (uploaded) {
    db.transaction(() => {
      // Retire old inferred fields before filling gaps from the uploaded revision.
      db.prepare(`
        UPDATE files SET sync_status = ?, cloud_url = ?, cloud_asset_id = ?, checksum = ?, file_size = ?, modified_at = ?
        WHERE id = ?
      `).run(status, cloudUrl ?? null, cloudAssetId ?? null, uploaded.checksum, uploaded.size, uploaded.modifiedAt, id);
      updateImportedAudioMetadata(id, uploaded.checksum, uploaded.bpm, uploaded.keyNote, uploaded.duration);
    })();
  } else {
    db.prepare('UPDATE files SET sync_status = ?, cloud_url = ?, cloud_asset_id = ? WHERE id = ?')
      .run(status, cloudUrl ?? null, cloudAssetId ?? null, id);
  }
}

// ── Sync Queue ────────────────────────────────────────────────────────────────

// A rescan can enqueue a standalone upload while the watcher is stabilizing
// the same WAV. Only discard waiting work once the owning project has a job.
function removeSupersededImports(fileId?: string) {
  return db.prepare(`
    DELETE FROM sync_queue
    WHERE type = 'dependency_upload' AND project_id = '__standalone__'
      AND status IN ('pending', 'retrying')
      ${fileId ? 'AND file_id = ?' : ''}
      AND EXISTS (
        SELECT 1 FROM files f JOIN sync_queue owned
          ON owned.file_id = f.id AND owned.project_id = f.project_id
        WHERE f.id = sync_queue.file_id AND f.project_id <> '__standalone__'
          AND owned.type = 'dependency_upload' AND owned.status IN ('pending', 'retrying', 'uploading')
      )
  `).run(...(fileId ? [fileId] : [])).changes;
}

export function enqueueSyncItemIdempotent(item: {
  id: string;
  project_id: string;
  file_id?: string;
  file_name?: string;
  type: string;
  priority?: number;
  created_at: string;
}): { inserted: boolean; id?: string; existingId?: string } {
  if (item.type === 'dependency_upload' && item.project_id === '__standalone__' && item.file_id) {
    const owned = db.prepare(`
      SELECT q.id FROM files f JOIN sync_queue q ON q.file_id = f.id AND q.project_id = f.project_id
      WHERE f.id = ? AND q.type = 'dependency_upload' AND q.status IN ('pending', 'retrying', 'uploading')
    `).get(item.file_id) as { id: string } | undefined;
    if (owned) return { inserted: false, existingId: owned.id };
  }
  const existing = db.prepare(`
    SELECT id FROM sync_queue
    WHERE type = ? AND project_id = ? AND COALESCE(file_id, '') = COALESCE(?, '')
      AND status IN ('pending', 'uploading', 'retrying')
    LIMIT 1
  `).get(item.type, item.project_id, item.file_id ?? null) as { id: string } | undefined;

  if (!existing) {
    db.prepare(`
      INSERT OR IGNORE INTO sync_queue (id, project_id, file_id, file_name, type, priority, created_at)
      VALUES (@id, @project_id, @file_id, @file_name, @type, @priority, @created_at)
    `).run({ priority: 5, file_id: null, file_name: null, ...item });
  }
  if (item.type === 'dependency_upload' && item.project_id !== '__standalone__' && item.file_id) {
    removeSupersededImports(item.file_id);
  }
  if (existing) return { inserted: false, existingId: existing.id };
  return { inserted: true, id: item.id };
}

export function enqueueSyncItem(item: {
  id: string;
  project_id: string;
  file_id?: string;
  file_name?: string;
  type: string;
  priority?: number;
  created_at: string;
}) {
  enqueueSyncItemIdempotent(item);
}

export function repairStalledQueue(): { recovered: number; deduped: number } {
  // 1. Reset uploading → pending (crash recovery)
  const resetResult = db.prepare(`
    UPDATE sync_queue SET status = 'pending', started_at = NULL
    WHERE status = 'uploading'
  `).run();
  const recovered = resetResult.changes;

  // 2. Collapse duplicate active rows — keep newest by created_at, delete rest
  const duplicates = db.prepare(`
    SELECT id FROM sync_queue
    WHERE status IN ('pending', 'retrying')
      AND id NOT IN (
        SELECT id FROM (
          SELECT id, ROW_NUMBER() OVER (
            PARTITION BY type, project_id, COALESCE(file_id, '')
            ORDER BY created_at DESC
          ) AS rn FROM sync_queue
          WHERE status IN ('pending', 'retrying')
        ) WHERE rn = 1
      )
  `).all() as { id: string }[];

  let deduped = 0;
  if (duplicates.length > 0) {
    const ids = duplicates.map(r => r.id);
    const placeholders = ids.map(() => '?').join(',');
    db.prepare(`DELETE FROM sync_queue WHERE id IN (${placeholders})`).run(...ids);
    deduped = ids.length;
  }

  // 3. Prune active rows whose file_id no longer resolves to a files row when
  //    a valid row exists for the same work item. Legacy watcher bug: re-adds
  //    of an already-indexed path enqueued with a freshly generated (never
  //    persisted) file_id, defeating the file_id-keyed dedup — existing user
  //    databases can still hold those rows, and each would double-upload via
  //    syncAgent's file_name fallback. Only deletes when a valid duplicate
  //    exists; solitary dangling rows are kept (the fallback still syncs them).
  const danglingDupes = db.prepare(`
    SELECT q.id FROM sync_queue q
    WHERE q.status IN ('pending', 'retrying')
      AND q.file_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM files f WHERE f.id = q.file_id)
      AND EXISTS (
        SELECT 1 FROM sync_queue q2
        JOIN files f2 ON f2.id = q2.file_id
        WHERE q2.id != q.id
          AND q2.status IN ('pending', 'uploading', 'retrying')
          AND q2.type = q.type
          AND q2.project_id = q.project_id
          AND COALESCE(q2.file_name, '') = COALESCE(q.file_name, '')
      )
  `).all() as { id: string }[];
  if (danglingDupes.length > 0) {
    const ids = danglingDupes.map(r => r.id);
    const placeholders = ids.map(() => '?').join(',');
    db.prepare(`DELETE FROM sync_queue WHERE id IN (${placeholders})`).run(...ids);
    deduped += ids.length;
  }

  deduped += removeSupersededImports();
  if (recovered > 0 || deduped > 0) {
    db.prepare(`
      INSERT INTO activity_log (id, type, message, created_at)
      VALUES (?, 'queue_repair', ?, ?)
    `).run(
      crypto.randomUUID(),
      `Queue repair: recovered ${recovered} stalled, deduped ${deduped} duplicates`,
      new Date().toISOString(),
    );
  }

  return { recovered, deduped };
}

export function getPendingSyncItems(limit = 10) {
  const now = new Date().toISOString();
  return db.prepare(`
    SELECT * FROM sync_queue
    WHERE status IN ('pending', 'retrying')
      AND (next_retry_at IS NULL OR next_retry_at <= ?)
      AND (type != 'checkpoint' OR NOT EXISTS (
        SELECT 1 FROM sync_queue earlier WHERE earlier.project_id=sync_queue.project_id
          AND earlier.type='checkpoint' AND earlier.rowid < sync_queue.rowid
          AND earlier.status IN ('pending','retrying','uploading')
      ))
    ORDER BY priority DESC, created_at ASC
    LIMIT ?
  `).all(now, limit);
}

/**
 * Bumps every active (pending/retrying) sync_queue row for a project to the
 * given priority so it's picked up ahead of the rest of the backlog on the
 * next tick — used by "Sync This Project" so a user's selection doesn't wait
 * behind thousands of unrelated already-queued files. Touches only rows for
 * this project_id; never resets status or duplicates rows.
 */
export function bumpProjectPriority(projectId: string, priority: number): number {
  const result = db.prepare(`
    UPDATE sync_queue SET priority = ?
    WHERE project_id = ? AND status IN ('pending', 'retrying')
  `).run(priority, projectId);
  return result.changes;
}

// Errors that retrying cannot fix: auth, permission, and not-found failures.
// Everything else (timeouts, 5xx, network drops) is considered transient.
const PERMANENT_SYNC_ERROR = /\b(401|403|404)\b|INVALID_TOKEN|PLAN_LIMIT|UNAUTHORIZED|FORBIDDEN|PERMISSION|NOT_FOUND/i;

export function isPermanentSyncError(message: string | null | undefined): boolean {
  return !!message && PERMANENT_SYNC_ERROR.test(message);
}

/**
 * Splits a project's failed queue rows into what "Sync This Project" may
 * safely retry vs what must stay blocked:
 *  - permanent: auth/permission/not-found errors — retrying can't fix them
 *  - missing:   the local file is gone from disk — retrying would just re-fail
 *  - retryable: everything else (transient network/server failures)
 */
export function classifyFailedRowsForProject(projectId: string): {
  retryable: string[];
  permanent: string[];
  missing: string[];
} {
  const rows = db.prepare(`
    SELECT q.id, q.error_message, f.local_status AS file_local_status, f.sync_status AS file_sync_status
    FROM sync_queue q
    LEFT JOIN files f ON f.id = q.file_id
    WHERE q.project_id = ? AND q.status = 'failed'
  `).all(projectId) as Array<{ id: string; error_message: string | null; file_local_status: string | null; file_sync_status: string | null }>;

  const retryable: string[] = [];
  const permanent: string[] = [];
  const missing: string[] = [];
  for (const row of rows) {
    if (row.file_local_status === 'missing' || row.file_sync_status === 'missing') missing.push(row.id);
    else if (isPermanentSyncError(row.error_message)) permanent.push(row.id);
    else retryable.push(row.id);
  }
  return { retryable, permanent, missing };
}

export interface ProjectRetrySummary {
  requeued: number;
  blockedPermanent: number;
  skippedMissing: number;
}

/**
 * Moves a project's transiently-failed rows back to pending at the given
 * priority. Pure UPDATE — never inserts, so it can't create duplicate queue
 * rows, and the status='failed' guard makes repeated invocation idempotent.
 * Permanent failures and missing-file rows are intentionally left untouched.
 */
export function requeueFailedForProject(projectId: string, priority: number): ProjectRetrySummary {
  const { retryable, permanent, missing } = classifyFailedRowsForProject(projectId);
  if (retryable.length > 0) {
    const placeholders = retryable.map(() => '?').join(',');
    db.prepare(`
      UPDATE sync_queue
      SET status = 'pending', retries = 0, error_message = NULL, next_retry_at = NULL, priority = ?
      WHERE id IN (${placeholders}) AND status = 'failed'
    `).run(priority, ...retryable);
  }
  return { requeued: retryable.length, blockedPermanent: permanent.length, skippedMissing: missing.length };
}

export function updateSyncItem(id: string, updates: Record<string, unknown>) {
  const keys = Object.keys(updates);
  const setClause = keys.map((k) => `${k} = ?`).join(', ');
  const values = keys.map((k) => updates[k]);
  db.prepare(`UPDATE sync_queue SET ${setClause} WHERE id = ?`).run(...values, id);
}

export function getSyncQueue() {
  return db.prepare('SELECT * FROM sync_queue ORDER BY created_at DESC LIMIT 50').all();
}

// ── Activity ──────────────────────────────────────────────────────────────────

export function logActivity(entry: {
  id: string;
  type: string;
  message: string;
  project_id?: string;
  file_id?: string;
  metadata?: Record<string, unknown>;
}) {
  db.prepare(`
    INSERT INTO activity_log (id, type, message, project_id, file_id, metadata, created_at)
    VALUES (@id, @type, @message, @project_id, @file_id, @metadata, @created_at)
  `).run({
    project_id: null,
    file_id: null,
    created_at: new Date().toISOString(),
    ...entry,
    metadata: entry.metadata ? JSON.stringify(entry.metadata) : null,
  });
}

export function getActivityLog(limit = 100) {
  return db.prepare('SELECT * FROM activity_log ORDER BY created_at DESC LIMIT ?').all(limit);
}

// ── Versions ──────────────────────────────────────────────────────────────────

export function createVersion(version: {
  id: string;
  project_id: string;
  file_path: string;
  file_size: number;
  checksum?: string;
  label?: string;
  version_type?: string;
  confirmed?: number;
  created_at: string;
}) {
  db.prepare(`
    INSERT INTO versions (id, project_id, file_path, file_size, checksum, label, version_type, confirmed, created_at)
    VALUES (@id, @project_id, @file_path, @file_size, @checksum, @label, @version_type, @confirmed, @created_at)
  `).run({
    label: 'version',
    version_type: 'project',
    confirmed: 1,
    ...version,
  });

  db.prepare('UPDATE projects SET version_count = version_count + 1 WHERE id = ?')
    .run(version.project_id);
}

export function getVersionsByProject(projectId: string, scope: 'history' | 'confirmed-project' = 'history') {
  if (scope === 'confirmed-project') {
    return db.prepare(
      "SELECT * FROM versions WHERE project_id = ? AND version_type = 'project' AND confirmed = 1 ORDER BY created_at DESC, rowid DESC LIMIT 2"
    ).all(projectId);
  }
  return db.prepare(
    'SELECT * FROM versions WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 50'
  ).all(projectId);
}

export function getConfirmedProjectVersionPair(projectId: string, first: string, second: string) {
  return db.prepare(
    "SELECT * FROM versions WHERE project_id = ? AND version_type = 'project' AND confirmed = 1 AND id IN (?, ?) ORDER BY created_at DESC, rowid DESC"
  ).all(projectId, first, second);
}

export function recordSyncedBounce(version: {
  id: string;
  project_id: string;
  file_path: string;
  file_size: number;
  checksum: string;
  label: string;
  created_at: string;
}) {
  db.transaction(() => {
    const existing = db.prepare(`
      SELECT id FROM versions WHERE project_id = @project_id AND (id = @id OR cloud_version_id = @id OR (
        file_path = @file_path AND checksum = @checksum AND cloud_version_id IS NULL AND version_type <> 'project'
        AND id = (SELECT id FROM versions WHERE project_id = @project_id AND file_path = @file_path ORDER BY created_at DESC, rowid DESC LIMIT 1)
      )) ORDER BY (id = @id OR cloud_version_id = @id) DESC LIMIT 1
    `).get(version) as { id: string } | undefined;
    if (existing) {
      db.prepare('UPDATE versions SET label = ?, cloud_version_id = ? WHERE id = ?').run(version.label, version.id, existing.id);
    } else {
      createVersion({ ...version, version_type: 'bounce' });
      db.prepare('UPDATE versions SET cloud_version_id = ? WHERE id = ?').run(version.id, version.id);
    }
  })();
}

export function addBounceCandidate(candidate: {
  id: string;
  project_id: string | null;
  file_path: string;
  file_name: string;
  file_size: number;
  checksum?: string | null;
  role: string;
  detected_at: string;
}) {
  // INSERT OR IGNORE prevents duplicates via unique index on file_path.
  // If the file was previously ignored but has a new checksum, update it back to pending.
  const existing = db.prepare('SELECT id, status, checksum FROM bounce_candidates WHERE file_path = ?').get(candidate.file_path) as any;
  if (existing) {
    // Re-open ignored candidates only if the file has changed (different checksum)
    if (existing.status === 'ignored' && candidate.checksum && existing.checksum !== candidate.checksum) {
      db.prepare(`UPDATE bounce_candidates SET status = 'pending', file_size = ?, checksum = ?, detected_at = ? WHERE file_path = ?`)
        .run(candidate.file_size, candidate.checksum, candidate.detected_at, candidate.file_path);
    }
    // Otherwise do nothing — candidate already exists (pending or resolved)
    return existing.id as string;
  }
  db.prepare(`
    INSERT INTO bounce_candidates (id, project_id, file_path, file_name, file_size, checksum, role, detected_at, status)
    VALUES (@id, @project_id, @file_path, @file_name, @file_size, @checksum, @role, @detected_at, 'pending')
  `).run({ checksum: null, ...candidate });
  return candidate.id;
}

export function getBounceCandidateById(id: string) {
  return db.prepare('SELECT * FROM bounce_candidates WHERE id = ?').get(id) as any;
}

export function getBounceCandidateByPath(filePath: string) {
  return db.prepare('SELECT * FROM bounce_candidates WHERE file_path = ?').get(filePath) as any;
}

export function getPendingBounceCandidates() {
  return db.prepare(
    "SELECT * FROM bounce_candidates WHERE status = 'pending' ORDER BY detected_at DESC LIMIT 20"
  ).all();
}

export function resolveBounceCandidate(id: string, status: 'confirmed' | 'ignored' | 'stem' | 'master') {
  db.prepare("UPDATE bounce_candidates SET status = ? WHERE id = ?").run(status, id);
}

export function hasBounceRevision(projectId: string, filePath: string, checksum: string): boolean {
  const row = db.prepare('SELECT id FROM versions WHERE project_id = ? AND file_path = ? AND checksum = ?').get(projectId, filePath, checksum);
  return !!row;
}

// ── Phase 1: File classifier columns ─────────────────────────────────────────

const CLASSIFICATION_VERSION = 1;

export function updateFileClassification(fileId: string, opts: {
  classifier_role: string;
  classifier_confidence: number;
  name_tokens: string; // JSON
}) {
  db.prepare(`
    UPDATE files
    SET classifier_role = ?,
        classifier_confidence = ?,
        name_tokens = ?,
        classification_version = ?
    WHERE id = ?
  `).run(
    opts.classifier_role,
    opts.classifier_confidence,
    opts.name_tokens,
    CLASSIFICATION_VERSION,
    fileId,
  );
}

export function updateFileClassificationByPath(filePath: string, opts: {
  classifier_role: string;
  classifier_confidence: number;
  name_tokens: string; // JSON
}): string | null {
  const row = db.prepare('SELECT id FROM files WHERE file_path = ?').get(filePath) as { id: string } | undefined;
  if (!row) return null;
  updateFileClassification(row.id, opts);
  return row.id;
}

export function getFileIdByPath(filePath: string): string | null {
  const row = db.prepare('SELECT id FROM files WHERE file_path = ?').get(filePath) as { id: string } | undefined;
  return row?.id ?? null;
}

// ── Phase 1: asset_associations ───────────────────────────────────────────────

export type AssociationRelationship =
  | 'same_project'
  | 'stem_of'
  | 'version_of'
  | 'exported_from'
  | 'duplicate_of'
  | 'reference_for';

export function upsertAssetAssociation(assoc: {
  id: string;
  source_file_id: string;
  target_file_id: string;
  relationship: AssociationRelationship;
  confidence: number;
  confirmed_by?: 'auto' | 'user' | 'undo' | null;
}) {
  db.prepare(`
    INSERT INTO asset_associations (id, source_file_id, target_file_id, relationship, confidence, confirmed_by, confirmed_at)
    VALUES (@id, @source_file_id, @target_file_id, @relationship, @confidence, @confirmed_by, @confirmed_at)
    ON CONFLICT(id) DO UPDATE SET
      confidence    = excluded.confidence,
      confirmed_by  = excluded.confirmed_by,
      confirmed_at  = excluded.confirmed_at
  `).run({
    confirmed_by: assoc.confirmed_by ?? null,
    confirmed_at: assoc.confirmed_by ? Math.floor(Date.now() / 1000) : null,
    id:             assoc.id,
    source_file_id: assoc.source_file_id,
    target_file_id: assoc.target_file_id,
    relationship:   assoc.relationship,
    confidence:     assoc.confidence,
  });
}

export function getAssociationsForFile(fileId: string) {
  return db.prepare(`
    SELECT * FROM asset_associations
    WHERE source_file_id = ? OR target_file_id = ?
    ORDER BY confidence DESC
  `).all(fileId, fileId);
}

export function confirmAssociation(id: string, confirmedBy: 'auto' | 'user') {
  db.prepare(`
    UPDATE asset_associations
    SET confirmed_by = ?, confirmed_at = ?
    WHERE id = ?
  `).run(confirmedBy, Math.floor(Date.now() / 1000), id);
}

export function undoAssociation(id: string) {
  db.prepare(`
    UPDATE asset_associations
    SET confirmed_by = 'undo', confirmed_at = ?
    WHERE id = ?
  `).run(Math.floor(Date.now() / 1000), id);
}

// ── Phase 1: association_queue ─────────────────────────────────────────────────

export type QueueStatus = 'pending' | 'confirmed' | 'rejected' | 'deferred';

export function enqueueAssociation(item: {
  id: string;
  file_ids: string[]; // stored as JSON
  suggested_project_id?: string | null;
  relationship: AssociationRelationship;
  confidence: number;
  signals: Record<string, unknown>;
}) {
  db.prepare(`
    INSERT OR IGNORE INTO association_queue
      (id, file_ids, suggested_project_id, relationship, confidence, signals, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', unixepoch())
  `).run(
    item.id,
    JSON.stringify(item.file_ids),
    item.suggested_project_id ?? null,
    item.relationship,
    item.confidence,
    JSON.stringify(item.signals),
  );
}

export function getPendingAssociations(limit = 20) {
  const rows = db.prepare(`
    SELECT * FROM association_queue
    WHERE status = 'pending'
    ORDER BY confidence DESC, created_at ASC
    LIMIT ?
  `).all(limit) as Array<Record<string, unknown>>;

  return rows.map(r => ({
    ...r,
    file_ids: JSON.parse(r.file_ids as string) as string[],
    signals:  JSON.parse(r.signals  as string) as Record<string, unknown>,
  }));
}

export function resolveAssociationQueue(id: string, status: QueueStatus) {
  db.prepare(`
    UPDATE association_queue
    SET status = ?, resolved_at = unixepoch()
    WHERE id = ?
  `).run(status, id);
}

// ── Rename / move reconciliation ──────────────────────────────────────────────

/** Mark a file as missing when it disappears from the filesystem. */
export function markFileMissing(filePath: string): void {
  db.prepare("UPDATE files SET local_status='missing', modified_at=? WHERE file_path=?")
    .run(new Date().toISOString(), filePath);
}

/** Return all missing-status files — used by reconciliation to find rename/move candidates. */
export function getMissingFiles(): Array<{ id: string; file_path: string; file_name: string; checksum: string | null; file_size: number; project_id: string | null; cloud_asset_id: string | null }> {
  return db.prepare("SELECT id, file_path, file_name, checksum, file_size, project_id, cloud_asset_id FROM files WHERE local_status='missing'").all() as any[];
}

/**
 * Reconcile a rename/move: repoint an existing file record to its new path.
 * Preserves the original id, project_id, cloud_asset_id, tags, and analysis,
 * and retargets a pending bounce confirmation only for verified content at an untracked destination.
 * Returns whether the existing asset can be reused without running ingestion or bounce detection.
 */
export function reconcileMovedFile(opts: {
  id: string;
  newPath: string;
  newSize: number;
  newMtime: string;
  verifiedChecksum: string | null;
}): boolean {
  return db.transaction(() => {
    const fileName = path.basename(opts.newPath);
    const moved = db.prepare(`
      UPDATE files
      SET file_path=?, file_name=?, file_size=?, modified_at=?,
          -- A move is the SAME file observed elsewhere: the row is updated in
          -- place, so discovered_at survives and no fake new identity is created.
          last_seen_at=?,
          local_status='present', reconciled_from=file_path,
          sync_status=CASE WHEN sync_status='synced' AND NULLIF(cloud_asset_id, '') IS NOT NULL THEN 'synced' ELSE 'pending' END
      WHERE id=?
      RETURNING sync_status, reconciled_from, project_id
    `).get(opts.newPath, fileName, opts.newSize, opts.newMtime, opts.newMtime, opts.id) as
      { sync_status: string; reconciled_from: string; project_id: string | null } | undefined;
    if (!moved) return false;

    const retargeted = db.prepare(`
      UPDATE bounce_candidates
      SET file_path = ?, file_name = ?, file_size = ?, project_id = ?
      WHERE file_path = ? AND status = 'pending'
        AND checksum = ?
        AND NOT EXISTS (SELECT 1 FROM bounce_candidates WHERE file_path = ?)
    `).run(opts.newPath, fileName, opts.newSize, moved.project_id, moved.reconciled_from, opts.verifiedChecksum, opts.newPath);
    const retired = retargeted.changes ? 0 : db.prepare(
      "DELETE FROM bounce_candidates WHERE file_path = ? AND status = 'pending'"
    ).run(moved.reconciled_from).changes;
    return moved.sync_status === 'synced' && !retired;
  })();
}

/** Mark a previously-missing file as present again (e.g. restored from backup). */
export function markFilePresent(filePath: string, nowIso?: string): void {
  // A reappearance is an observation, so last_seen_at advances — but
  // discovered_at stays put: the file was first found when it was first found,
  // and a restore does not rewrite that history.
  db.prepare("UPDATE files SET local_status='present', last_seen_at=COALESCE(?, last_seen_at) WHERE file_path=?")
    .run(nowIso ?? null, filePath);
}

/** Returns DB diagnostics for the diagnostics page. */
export function getDiagnostics(): {
  fileCount: number;
  projectCount: number;
  dbSizeBytes: number;
  queueCounts: Record<string, number>;
  missingFileCount: number;
  activityLogCount: number;
} {
  const fileCount = (db.prepare('SELECT COUNT(*) as c FROM files').get() as any).c;
  const projectCount = (db.prepare('SELECT COUNT(*) as c FROM projects').get() as any).c;
  const pageCount = (db.pragma('page_count') as any)[0]?.page_count ?? 0;
  const pageSize = (db.pragma('page_size') as any)[0]?.page_size ?? 4096;
  const dbSizeBytes = pageCount * pageSize;
  const missingFileCount = (db.prepare("SELECT COUNT(*) as c FROM files WHERE local_status='missing'").get() as any).c;
  const activityLogCount = (db.prepare('SELECT COUNT(*) as c FROM activity_log').get() as any).c;
  return { fileCount, projectCount, dbSizeBytes, queueCounts: getSyncQueueCounts(), missingFileCount, activityLogCount };
}

// ── Restored projects ────────────────────────────────────────────────────────

export interface RestoredProject {
  id: string;
  source_project_id: string;
  source_version_id: string;
  share_id: string;
  owner_user_id?: string | null;
  local_checkout_id?: string | null;
  collaborator_permission: string;
  parent_version_id?: string | null;
  local_project_path: string;
  project_name: string;
  daw_type?: string | null;
  file_count: number;
  total_size: number;
  sha256_manifest?: string | null;
  restored_at: string;
  last_opened_at?: string | null;
}

export function insertRestoredProject(p: Omit<RestoredProject, 'id'>): RestoredProject {
  const id = crypto.randomUUID();
  db.prepare(`
    INSERT INTO restored_projects
      (id, source_project_id, source_version_id, share_id, owner_user_id,
       local_checkout_id, collaborator_permission, parent_version_id,
       local_project_path, project_name, daw_type, file_count, total_size,
       sha256_manifest, restored_at, last_opened_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    id, p.source_project_id, p.source_version_id, p.share_id,
    p.owner_user_id ?? null, p.local_checkout_id ?? null,
    p.collaborator_permission, p.parent_version_id ?? null,
    p.local_project_path, p.project_name, p.daw_type ?? null,
    p.file_count, p.total_size, p.sha256_manifest ?? null,
    p.restored_at, p.last_opened_at ?? null,
  );
  return { id, ...p };
}

/**
 * The restored checkout a local project was adopted from, if any.
 *
 * Keyed on local_project_path because adoption sets projects.file_path to the
 * restored DAW project path — that is the only link between the two tables.
 */
export function getRestoredProjectByLocalPath(localProjectPath: string): RestoredProject | null {
  return (db.prepare("SELECT * FROM restored_projects WHERE local_project_path = ? ORDER BY restored_at DESC LIMIT 1")
    .get(localProjectPath) as RestoredProject) ?? null;
}

export function getRestoredProjectByShare(shareId: string): RestoredProject | null {
  return (db.prepare('SELECT * FROM restored_projects WHERE share_id = ? ORDER BY restored_at DESC LIMIT 1')
    .get(shareId) ?? null) as RestoredProject | null;
}

export function touchRestoredProject(id: string): void {
  db.prepare('UPDATE restored_projects SET last_opened_at = ? WHERE id = ?')
    .run(new Date().toISOString(), id);
}

// ── Project Brain ────────────────────────────────────────────────────────────

export interface ProjectFactRow {
  id: string; project_id: string; key: string; value: string;
  kind: string; source_origin: string; source_producer: string;
  observed_at: string; superseded_at: string | null;
}

/** All rows for a project, believed and superseded, newest first. */
export function getProjectFactRows(projectId: string): ProjectFactRow[] {
  return db.prepare('SELECT * FROM project_facts WHERE project_id = ? ORDER BY observed_at DESC, id ASC')
    .all(projectId) as ProjectFactRow[];
}

/** The currently-believed fact for a key, or null. */
export function getBelievedFactRow(projectId: string, key: string): ProjectFactRow | null {
  return (db.prepare('SELECT * FROM project_facts WHERE project_id = ? AND key = ? AND superseded_at IS NULL')
    .get(projectId, key) as ProjectFactRow) ?? null;
}

export function insertProjectFact(row: ProjectFactRow): void {
  db.prepare(`INSERT INTO project_facts
    (id, project_id, key, value, kind, source_origin, source_producer, observed_at, superseded_at)
    VALUES (@id, @project_id, @key, @value, @kind, @source_origin, @source_producer, @observed_at, @superseded_at)`)
    .run(row);
}

export function supersedeProjectFact(id: string, supersededAt: string): void {
  db.prepare('UPDATE project_facts SET superseded_at = ? WHERE id = ? AND superseded_at IS NULL')
    .run(supersededAt, id);
}

/**
 * Flatten the index into records the brain can rank.
 *
 * Deliberately selects no absolute path: retrieval results may be handed to a
 * model, and the opaque id is enough for main to resolve a path later.
 */
export function getBrainRecordRows(limit = 20_000) {
  const projects = db.prepare(`
    SELECT id, id AS project_id, project_name AS name, project_name, daw_type,
           NULL AS role, NULL AS file_type, NULL AS bpm, NULL AS key_note,
           sync_status AS status, modified_at
    FROM projects
  `).all();
  const files = db.prepare(`
    SELECT f.id, f.project_id, f.file_name AS name,
           COALESCE(p.project_name, '') AS project_name, p.daw_type,
           f.role, f.file_type, f.bpm, f.key_note,
           COALESCE(f.local_status, f.sync_status) AS status, f.modified_at
    FROM files f LEFT JOIN projects p ON f.project_id = p.id
    LIMIT ?
  `).all(limit);
  return { projects, files };
}

// ── Project Brain: episodic + recency queries ────────────────────────────────

/**
 * Activity within a time range, newest first.
 *
 * getActivityLog(limit) could only answer "the last N things"; questions like
 * "what changed yesterday?" need a bounded window, and a LIMIT-based answer
 * silently lies when the window is busier than the limit.
 */
export function getActivityInRange(fromIso: string, toIso: string, limit = 500) {
  return db.prepare(`
    SELECT a.*, p.project_name
    FROM activity_log a LEFT JOIN projects p ON a.project_id = p.id
    WHERE a.created_at >= ? AND a.created_at <= ?
    ORDER BY a.created_at DESC
    LIMIT ?
  `).all(fromIso, toIso, limit);
}

export function getActivityForProject(projectId: string, limit = 200) {
  return db.prepare(`
    SELECT * FROM activity_log WHERE project_id = ? ORDER BY created_at DESC LIMIT ?
  `).all(projectId, limit);
}

/** Projects touched within a window, most recently modified first. */
export function getRecentProjects(sinceIso: string, limit = 50) {
  return db.prepare(`
    SELECT * FROM projects WHERE modified_at >= ? ORDER BY modified_at DESC LIMIT ?
  `).all(sinceIso, limit);
}

/** Files touched within a window, with their project for display. */
export function getRecentFiles(sinceIso: string, limit = 200) {
  return db.prepare(`
    SELECT f.*, p.project_name, p.daw_type
    FROM files f LEFT JOIN projects p ON f.project_id = p.id
    WHERE f.modified_at >= ?
    ORDER BY f.modified_at DESC LIMIT ?
  `).all(sinceIso, limit);
}

/**
 * Files in a project modified since a published version was created.
 *
 * Answers "what changed since version 4?" and "which projects have files that
 * changed since I last shared them?" from timestamps the index already owns —
 * no model, no guessing.
 */
export function getFilesChangedSinceVersion(projectId: string, versionId: string) {
  const v = db.prepare('SELECT created_at FROM versions WHERE id = ? AND project_id = ?')
    .get(versionId, projectId) as { created_at?: string } | undefined;
  if (!v?.created_at) return null;
  const rows = db.prepare(`
    SELECT f.* FROM files f
    WHERE f.project_id = ? AND f.modified_at > ?
    ORDER BY f.modified_at DESC
  `).all(projectId, v.created_at);
  return { sinceIso: v.created_at, files: rows };
}


// ── Canonical memory (project_facts), replacing the legacy electron-store ────
//
// Scope: a string project id, or null for GLOBAL memory. The legacy memory:*
// store was app-wide, and forcing those entries under some arbitrary project
// would misclassify them, so the scope is modelled honestly instead.
//
// Writes supersede rather than overwrite, so "delete" hides a memory from the
// user without destroying the record of it having existed.

export interface MemoryRecord {
  key: string;
  value: string;
  category: string;
  createdAt: string;
  updatedAt: string;
}

/** The currently-believed memory row for a scope+key, or null. */
export function getBelievedMemoryRow(scope: string | null, key: string) {
  return db.prepare(`
    SELECT * FROM project_facts
    WHERE COALESCE(project_id, '') = COALESCE(?, '') AND key = ? AND superseded_at IS NULL
  `).get(scope ?? null, key) as any ?? null;
}

/**
 * Believed memory for a scope, in the legacy list shape.
 *
 * createdAt is the EARLIEST observed_at across every row for that key,
 * including superseded ones — the legacy store preserved createdAt across
 * updates, and the append-only history is exactly what makes that recoverable.
 */
export function listMemory(scope: string | null): MemoryRecord[] {
  return db.prepare(`
    SELECT f.key, f.value, COALESCE(f.category, 'note') AS category,
           (SELECT MIN(h.observed_at) FROM project_facts h
             WHERE COALESCE(h.project_id,'') = COALESCE(f.project_id,'') AND h.key = f.key) AS createdAt,
           f.observed_at AS updatedAt
    FROM project_facts f
    WHERE COALESCE(f.project_id,'') = COALESCE(?, '')
      AND f.superseded_at IS NULL
      AND f.kind = 'stated'
    ORDER BY f.observed_at DESC, f.key ASC
  `).all(scope ?? null) as MemoryRecord[];
}

export function insertMemoryFact(row: {
  id: string; project_id: string | null; key: string; value: string;
  kind: string; source_origin: string; source_producer: string;
  observed_at: string; category: string | null;
}) {
  db.prepare(`
    INSERT INTO project_facts
      (id, project_id, key, value, kind, source_origin, source_producer, observed_at, category, superseded_at)
    VALUES (@id, @project_id, @key, @value, @kind, @source_origin, @source_producer, @observed_at, @category, NULL)
  `).run(row);
}

/**
 * Supersede exactly one record, by id.
 *
 * Deliberately id-scoped: deleting a memory must never touch unrelated project
 * facts, so there is no key- or scope-wide delete here at all.
 */
export function supersedeMemoryFact(id: string, supersededAt: string) {
  db.prepare('UPDATE project_facts SET superseded_at = ? WHERE id = ? AND superseded_at IS NULL')
    .run(supersededAt, id);
}

/**
 * Believed memory for a scope, carrying its provenance.
 *
 * listMemory() returns the legacy UI shape; this one keeps kind/origin/producer
 * so the assistant can say WHERE a memory came from — the difference between
 * "you told me" and "the index worked it out" is the whole point of the
 * fact/inference split, and it would be lost if retrieval flattened it.
 */
export function listMemoryWithProvenance(scope: string | null) {
  return db.prepare(`
    SELECT key, value, COALESCE(category, 'note') AS category,
           kind, source_origin AS origin, source_producer AS producer,
           observed_at AS observedAt
    FROM project_facts
    WHERE COALESCE(project_id, '') = COALESCE(?, '')
      AND superseded_at IS NULL
      AND kind = 'stated'
    ORDER BY observed_at DESC, key ASC
  `).all(scope ?? null) as Array<{
    key: string; value: string; category: string;
    kind: string; origin: string; producer: string; observedAt: string;
  }>;
}

/** Believed GLOBAL memory rows, for the legacy migration to compare against. */
export function listMemoryRowsForMigration() {
  return db.prepare(`
    SELECT id, key, value, kind, observed_at FROM project_facts
    WHERE project_id IS NULL AND superseded_at IS NULL
  `).all() as Array<{ id: string; key: string; value: string; kind: string; observed_at: string }>;
}
