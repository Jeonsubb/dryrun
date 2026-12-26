/**
 * Runbook memory: what worked last time for an incident that looked like this.
 *
 * After a verified recovery the plan is stored under a fingerprint of the
 * symptoms. When a later incident matches, the stored plan skips triage,
 * investigation and diagnosis and goes straight to rehearsal. It is still
 * rehearsed and verified, so a wrong match costs one rehearsal, not an outage.
 */
import type { ActionCall } from '../world/actions.js';
import { queueStats } from '../world/observe.js';
import type { World } from '../world/world.js';
import type { JournalStore, RunbookRecord } from './journal.js';

export interface RunbookMatch {
  id: string;
  similarity: number;
  cause: string;
  plan: ActionCall[];
  uses: number;
  wins: number;
}

export const MATCH_THRESHOLD = 0.6;

export function jaccard(a: string[], b: string[]): number {
  const sa = new Set(a);
  const sb = new Set(b);
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter += 1;
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

/** Placeholder stored instead of a value that is different in every incident. */
const HEAD_MESSAGE = '$failing_head_message';

function generalize(plan: ActionCall[]): ActionCall[] {
  return plan.map((c) => (c.name === 'quarantine_message' ? { name: c.name, args: { ...c.args, message_id: HEAD_MESSAGE } } : c));
}

/** Fills placeholders from the current state of the environment. */
export function bindPlan(plan: ActionCall[], w: World): ActionCall[] {
  return plan.map((c) => {
    if (c.name === 'quarantine_message' && c.args.message_id === HEAD_MESSAGE) {
      // Looked up the same way a specialist would: the head message that keeps being redelivered.
      const head = (queueStats(w).data as { head_messages: { id: string; delivery_count: number }[] }).head_messages;
      const id = head.find((m) => m.delivery_count > 0)?.id ?? 'none';
      return { name: c.name, args: { ...c.args, message_id: id } };
    }
    return c;
  });
}

function hash(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

export class RunbookMemory {
  constructor(
    private readonly store: JournalStore,
    private readonly scope: string,
  ) {}

  list(): RunbookRecord[] {
    return this.store.listRunbooks(this.scope);
  }

  match(features: string[]): RunbookMatch | null {
    let best: RunbookMatch | null = null;
    for (const rb of this.list()) {
      const similarity = jaccard(features, rb.features);
      if (similarity >= MATCH_THRESHOLD && (!best || similarity > best.similarity)) {
        best = { id: rb.id, similarity: Math.round(similarity * 100) / 100, cause: rb.cause, plan: rb.plan as ActionCall[], uses: rb.uses, wins: rb.wins };
      }
    }
    return best;
  }

  /** Stores a verified plan. An existing runbook for the same symptoms is replaced. */
  save(features: string[], plan: ActionCall[], cause: string): RunbookRecord {
    const now = Date.now();
    const existing = this.match(features);
    const rb: RunbookRecord = {
      id: existing?.id ?? `rb_${hash(this.scope + features.join('|'))}`,
      scope: this.scope,
      features,
      plan: generalize(plan),
      cause,
      uses: existing?.uses ?? 0,
      wins: existing?.wins ?? 0,
      createdAt: now,
      updatedAt: now,
    };
    this.store.saveRunbook(rb);
    return rb;
  }

  recordUse(id: string, won: boolean): void {
    const rb = this.list().find((r) => r.id === id);
    if (!rb) return;
    rb.uses += 1;
    if (won) rb.wins += 1;
    rb.updatedAt = Date.now();
    this.store.saveRunbook(rb);
  }
}
