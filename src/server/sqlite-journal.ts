/**
 * The journal on disk. The only part of Dryrun that needs a file system: everywhere
 * else a `JournalStore` is enough, which is why the same server also runs in a browser.
 */
import { DatabaseSync } from 'node:sqlite';
import type { JournalEvent, JournalStore, RunbookRecord, RunRecord } from '../runtime/journal.js';
import { FIRST, seal } from '../runtime/seal.js';

export class SqliteJournal implements JournalStore {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    // Entries live for a day, so an older file is emptied instead of migrated.
    const columns = this.db.prepare('PRAGMA table_info(events)').all() as { name: string }[];
    if (columns.length > 0 && !columns.some((c) => c.name === 'hash')) this.db.exec('DROP TABLE events');
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        meta TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS runs_session ON runs(session_id, created_at);
      CREATE TABLE IF NOT EXISTS events (
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        vt REAL NOT NULL,
        type TEXT NOT NULL,
        data TEXT NOT NULL,
        hash TEXT NOT NULL,
        PRIMARY KEY (run_id, seq)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS runbooks (
        id TEXT NOT NULL,
        scope TEXT NOT NULL,
        features TEXT NOT NULL,
        plan TEXT NOT NULL,
        cause TEXT NOT NULL,
        uses INTEGER NOT NULL,
        wins INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope, id)
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        saved_at INTEGER NOT NULL,
        active INTEGER NOT NULL,
        state TEXT NOT NULL
      );
    `);
  }

  createRun(run: RunRecord): void {
    this.db
      .prepare('INSERT INTO runs (id, session_id, created_at, status, meta) VALUES (?, ?, ?, ?, ?)')
      .run(run.id, run.sessionId, run.createdAt, run.status, JSON.stringify(run.meta));
  }

  updateRun(id: string, patch: { status?: string; meta?: Record<string, unknown> }): void {
    const cur = this.getRun(id);
    if (!cur) return;
    this.db
      .prepare('UPDATE runs SET status = ?, meta = ? WHERE id = ?')
      .run(patch.status ?? cur.status, JSON.stringify({ ...cur.meta, ...(patch.meta ?? {}) }), id);
  }

  getRun(id: string): RunRecord | null {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? toRun(row) : null;
  }

  listRuns(sessionId: string): RunRecord[] {
    const rows = this.db.prepare('SELECT * FROM runs WHERE session_id = ? ORDER BY created_at').all(sessionId) as Record<string, unknown>[];
    return rows.map(toRun);
  }

  append(runId: string, type: string, data: unknown, vt: number): JournalEvent {
    const last = this.db.prepare('SELECT seq, hash FROM events WHERE run_id = ? ORDER BY seq DESC LIMIT 1').get(runId) as { seq: number; hash: string } | undefined;
    const entry = { runId, seq: Number(last?.seq ?? 0) + 1, ts: Date.now(), vt, type, data };
    const ev: JournalEvent = { ...entry, hash: seal(entry, last?.hash ?? FIRST) };
    this.db
      .prepare('INSERT INTO events (run_id, seq, ts, vt, type, data, hash) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(runId, ev.seq, ev.ts, vt, type, JSON.stringify(data ?? null), ev.hash);
    return ev;
  }

  read(runId: string, afterSeq = 0): JournalEvent[] {
    const rows = this.db
      .prepare('SELECT run_id, seq, ts, vt, type, data, hash FROM events WHERE run_id = ? AND seq > ? ORDER BY seq')
      .all(runId, afterSeq) as Record<string, unknown>[];
    return rows.map((r) => ({
      runId: String(r.run_id),
      seq: Number(r.seq),
      ts: Number(r.ts),
      vt: Number(r.vt),
      type: String(r.type),
      data: JSON.parse(String(r.data)),
      hash: String(r.hash),
    }));
  }

  saveRunbook(rb: RunbookRecord): void {
    this.db
      .prepare(
        `INSERT INTO runbooks (id, scope, features, plan, cause, uses, wins, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope, id) DO UPDATE SET features = excluded.features, plan = excluded.plan, cause = excluded.cause,
           uses = excluded.uses, wins = excluded.wins, updated_at = excluded.updated_at`,
      )
      .run(rb.id, rb.scope, JSON.stringify(rb.features), JSON.stringify(rb.plan), rb.cause, rb.uses, rb.wins, rb.createdAt, rb.updatedAt);
  }

  listRunbooks(scope: string): RunbookRecord[] {
    const rows = this.db.prepare('SELECT * FROM runbooks WHERE scope = ? ORDER BY updated_at DESC').all(scope) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      scope: String(r.scope),
      features: JSON.parse(String(r.features)),
      plan: JSON.parse(String(r.plan)),
      cause: String(r.cause),
      uses: Number(r.uses),
      wins: Number(r.wins),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }));
  }

  deleteRunbooks(scope: string): void {
    this.db.prepare('DELETE FROM runbooks WHERE scope = ?').run(scope);
  }

  saveSession(id: string, atMs: number, active: boolean, state: unknown): void {
    this.db
      .prepare(
        `INSERT INTO sessions (id, saved_at, active, state) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET saved_at = excluded.saved_at, active = excluded.active, state = excluded.state`,
      )
      .run(id, atMs, active ? 1 : 0, JSON.stringify(state));
  }

  loadSession(id: string): unknown {
    const row = this.db.prepare('SELECT state FROM sessions WHERE id = ?').get(id) as { state: string } | undefined;
    return row ? JSON.parse(row.state) : null;
  }

  activeSessions(): string[] {
    return (this.db.prepare('SELECT id FROM sessions WHERE active = 1 ORDER BY saved_at DESC').all() as { id: string }[]).map((r) => r.id);
  }

  dropSession(id: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  purge(beforeMs: number): number {
    this.db.prepare('DELETE FROM sessions WHERE saved_at < ?').run(beforeMs);
    this.db.prepare('DELETE FROM events WHERE run_id IN (SELECT id FROM runs WHERE created_at < ?)').run(beforeMs);
    const res = this.db.prepare('DELETE FROM runs WHERE created_at < ?').run(beforeMs);
    this.db.prepare('DELETE FROM runbooks WHERE updated_at < ?').run(beforeMs);
    return Number(res.changes);
  }

  close(): void {
    this.db.close();
  }
}

function toRun(row: Record<string, unknown>): RunRecord {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    createdAt: Number(row.created_at),
    status: String(row.status),
    meta: JSON.parse(String(row.meta)),
  };
}
