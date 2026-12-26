/**
 * The run journal: an append-only log of everything a run did.
 *
 * It is both the audit trail shown in the UI and the source of truth for
 * recovery. A run that dies is rebuilt from its journal alone: completed steps
 * are replayed from their recorded results instead of being executed again.
 */
import { DatabaseSync } from 'node:sqlite';

export interface JournalEvent {
  runId: string;
  seq: number;
  /** Wall-clock milliseconds. */
  ts: number;
  /** Virtual time of the environment when the event was written. */
  vt: number;
  type: string;
  data: unknown;
}

export interface RunRecord {
  id: string;
  sessionId: string;
  createdAt: number;
  status: string;
  meta: Record<string, unknown>;
}

export interface RunbookRecord {
  id: string;
  scope: string;
  features: string[];
  plan: unknown;
  cause: string;
  uses: number;
  wins: number;
  createdAt: number;
  updatedAt: number;
}

export interface JournalStore {
  createRun(run: RunRecord): void;
  updateRun(id: string, patch: { status?: string; meta?: Record<string, unknown> }): void;
  getRun(id: string): RunRecord | null;
  listRuns(sessionId: string): RunRecord[];
  append(runId: string, type: string, data: unknown, vt: number): JournalEvent;
  read(runId: string, afterSeq?: number): JournalEvent[];
  saveRunbook(rb: RunbookRecord): void;
  listRunbooks(scope: string): RunbookRecord[];
  deleteRunbooks(scope: string): void;
  /** Drops runs, their events and runbooks that were last touched before `beforeMs`. */
  purge(beforeMs: number): number;
  close(): void;
}

export class MemoryJournal implements JournalStore {
  private runs = new Map<string, RunRecord>();
  private events = new Map<string, JournalEvent[]>();
  private runbooks = new Map<string, RunbookRecord>();

  createRun(run: RunRecord): void {
    this.runs.set(run.id, structuredClone(run));
    this.events.set(run.id, []);
  }

  updateRun(id: string, patch: { status?: string; meta?: Record<string, unknown> }): void {
    const r = this.runs.get(id);
    if (!r) return;
    if (patch.status) r.status = patch.status;
    if (patch.meta) r.meta = { ...r.meta, ...patch.meta };
  }

  getRun(id: string): RunRecord | null {
    const r = this.runs.get(id);
    return r ? structuredClone(r) : null;
  }

  listRuns(sessionId: string): RunRecord[] {
    return [...this.runs.values()].filter((r) => r.sessionId === sessionId).map((r) => structuredClone(r));
  }

  append(runId: string, type: string, data: unknown, vt: number): JournalEvent {
    const list = this.events.get(runId) ?? [];
    this.events.set(runId, list);
    const ev: JournalEvent = { runId, seq: list.length + 1, ts: Date.now(), vt, type, data: structuredClone(data) };
    list.push(ev);
    return ev;
  }

  read(runId: string, afterSeq = 0): JournalEvent[] {
    return (this.events.get(runId) ?? []).filter((e) => e.seq > afterSeq);
  }

  saveRunbook(rb: RunbookRecord): void {
    this.runbooks.set(rb.id, structuredClone(rb));
  }

  listRunbooks(scope: string): RunbookRecord[] {
    return [...this.runbooks.values()].filter((r) => r.scope === scope).map((r) => structuredClone(r));
  }

  deleteRunbooks(scope: string): void {
    for (const [id, rb] of this.runbooks) if (rb.scope === scope) this.runbooks.delete(id);
  }

  purge(beforeMs: number): number {
    let n = 0;
    for (const [id, run] of this.runs) {
      if (run.createdAt < beforeMs) {
        this.runs.delete(id);
        this.events.delete(id);
        n += 1;
      }
    }
    for (const [id, rb] of this.runbooks) if (rb.updatedAt < beforeMs) this.runbooks.delete(id);
    return n;
  }

  close(): void {}
}

export class SqliteJournal implements JournalStore {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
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
        PRIMARY KEY (run_id, seq)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS runbooks (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        features TEXT NOT NULL,
        plan TEXT NOT NULL,
        cause TEXT NOT NULL,
        uses INTEGER NOT NULL,
        wins INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS runbooks_scope ON runbooks(scope);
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
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM events WHERE run_id = ?').get(runId) as { n: number };
    const ev: JournalEvent = { runId, seq: Number(row.n) + 1, ts: Date.now(), vt, type, data };
    this.db
      .prepare('INSERT INTO events (run_id, seq, ts, vt, type, data) VALUES (?, ?, ?, ?, ?, ?)')
      .run(runId, ev.seq, ev.ts, vt, type, JSON.stringify(data ?? null));
    return ev;
  }

  read(runId: string, afterSeq = 0): JournalEvent[] {
    const rows = this.db
      .prepare('SELECT run_id, seq, ts, vt, type, data FROM events WHERE run_id = ? AND seq > ? ORDER BY seq')
      .all(runId, afterSeq) as Record<string, unknown>[];
    return rows.map((r) => ({
      runId: String(r.run_id),
      seq: Number(r.seq),
      ts: Number(r.ts),
      vt: Number(r.vt),
      type: String(r.type),
      data: JSON.parse(String(r.data)),
    }));
  }

  saveRunbook(rb: RunbookRecord): void {
    this.db
      .prepare(
        `INSERT INTO runbooks (id, scope, features, plan, cause, uses, wins, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET features = excluded.features, plan = excluded.plan, cause = excluded.cause,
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

  purge(beforeMs: number): number {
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
