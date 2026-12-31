/**
 * The run journal: an append-only log of everything a run did.
 *
 * It is both the audit trail shown in the UI and the source of truth for
 * recovery. A run that dies is rebuilt from its journal alone: completed steps
 * are replayed from their recorded results instead of being executed again.
 *
 * Every entry is sealed together with the one before it (seal.ts), so an audit
 * trail that was edited later can be told from one that was not (record.ts).
 */
import { FIRST, seal } from './seal.js';

export interface JournalEvent {
  runId: string;
  seq: number;
  /** Wall-clock milliseconds. */
  ts: number;
  /** Virtual time of the environment when the event was written. */
  vt: number;
  type: string;
  data: unknown;
  /** SHA-256 over this entry and the hash of the one before it. */
  hash: string;
}

export interface RunRecord {
  id: string;
  sessionId: string;
  createdAt: number;
  status: string;
  meta: Record<string, unknown>;
}

export interface RunbookRecord {
  /** Named after its symptoms. Unique within its scope. */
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
  /**
   * The whole session as it was at one moment, so that a new process can go on from there.
   * Only a journal that outlives the process has this. In a browser tab there is nothing to outlive.
   */
  saveSession?(id: string, atMs: number, active: boolean, state: unknown): void;
  loadSession?(id: string): unknown;
  /** Sessions with an incident that was going on when they were last saved. */
  activeSessions?(): string[];
  dropSession?(id: string): void;
  /** Drops runs, their events, saved sessions and runbooks that were last touched before `beforeMs`. */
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
    const entry = { runId, seq: list.length + 1, ts: Date.now(), vt, type, data: structuredClone(data) };
    const ev: JournalEvent = { ...entry, hash: seal(entry, list[list.length - 1]?.hash ?? FIRST) };
    list.push(ev);
    return ev;
  }

  read(runId: string, afterSeq = 0): JournalEvent[] {
    return (this.events.get(runId) ?? []).filter((e) => e.seq > afterSeq);
  }

  saveRunbook(rb: RunbookRecord): void {
    this.runbooks.set(`${rb.scope}/${rb.id}`, structuredClone(rb));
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
