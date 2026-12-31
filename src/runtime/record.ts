/**
 * The record of an incident, and how to check it.
 *
 * The journal says what was decided and why. This file answers three questions about it, from
 * the record alone, for somebody who trusts neither the agents nor the one who hands it over:
 *
 *  1. Was it changed afterwards? Every entry is sealed together with the one before it.
 *  2. Did the copies really say that? The state of the store at every rehearsal is part of the
 *     record. A rehearsal is the same every time, so it is run again here.
 *  3. Was every change to production allowed? Each one needs a rehearsal of that plan and a yes
 *     from the policy, which is asked again here, or from a person.
 *
 * The seals alone would not be enough: whoever can write the file can calculate them again.
 * They cannot make a restart hold that does not.
 */
import { actionKey, describeAction, type ActionCall } from '../world/actions.js';
import type { World } from '../world/world.js';
import type { JournalEvent, RunRecord } from './journal.js';
import { decide, type Decision, type Mode, type Part } from './policy.js';
import { planKey, rehearse, type BranchResult, type RehearsalOptions, type RehearsalReport } from './rehearsal.js';
import { canonical, FIRST, seal } from './seal.js';

export interface IncidentRecord {
  run: RunRecord;
  events: JournalEvent[];
}

/** Everything a rehearsal needs to be run again. */
export interface Snapshot {
  key: string;
  plans: ActionCall[][];
  options: RehearsalOptions;
  world: World;
}

type Verdict = Pick<BranchResult, 'verdict' | 'timeToRecoverS' | 'relapseAtS'>;

export interface RecordCheck {
  ok: boolean;
  entries: number;
  /** The first entry whose seal does not fit, or null. */
  brokenAt: number | null;
  /** Seal of the last entry. Whoever noted it down when the incident ended can tell whether this is the same record. */
  head: string;
  /** Copies of the store that were run again. */
  rehearsals: number;
  /** Rehearsals that come out differently when they are run again. */
  differ: { key: string; plan: ActionCall[]; recorded: Verdict | null; again: Verdict | null }[];
  changes: { what: string; allowedBy: 'policy' | 'person' | null; by?: string; problem?: string }[];
}

/** A rehearsal event: the report, with the id of the chosen plan instead of the plan. */
type Told = Omit<RehearsalReport, 'chosen'> & { key: string; chosen: number | null };

const said = (r: Omit<Told, 'key'> & { key?: string }) => canonical({ ...r, key: undefined, noteKey: undefined, wallMs: undefined });
const all = (r: Pick<Told, 'baseline' | 'branches' | 'comparison'>) => [r.baseline, ...r.branches, ...(r.comparison ? [r.comparison] : [])];
const short = (b: BranchResult | undefined): Verdict | null => (b ? { verdict: b.verdict, timeToRecoverS: b.timeToRecoverS, relapseAtS: b.relapseAtS } : null);

export function checkRecord({ events }: IncidentRecord): RecordCheck {
  let brokenAt: number | null = null;
  let before = FIRST;
  events.forEach((e, i) => {
    if (brokenAt === null && (e.seq !== i + 1 || e.hash !== seal(e, before))) brokenAt = i + 1;
    before = e.hash;
  });

  const differ: RecordCheck['differ'] = [];
  const changes: RecordCheck['changes'] = [];
  const snapshots = new Map<string, Snapshot>();
  const told: Told[] = [];
  let gate: { actions: ActionCall[]; decision: Decision; mode: Mode; ask: Part[]; branch: BranchResult | undefined } | null = null;
  let person: { actions: ActionCall[]; by: string } | null = null;

  for (const e of events) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d = e.data as any;
    if (e.type === 'snapshot') snapshots.set(d.key, d);
    if (e.type === 'rehearsal') {
      told.push(d);
      const s = snapshots.get(d.key);
      const again = s && rehearse(s.world, s.plans, s.options);
      if (!again) differ.push({ key: d.key, plan: [], recorded: null, again: null });
      else if (said({ ...again, chosen: again.chosen?.id ?? null }) !== said(d)) {
        const now = all(again);
        const b = all(d).find((x) => canonical(x) !== canonical(now.find((y) => y.id === x.id && y.label === x.label)));
        differ.push({ key: d.key, plan: b?.plan ?? [], recorded: short(b), again: short(now.find((y) => y.label === b?.label)) });
      }
    }
    if (e.type === 'phase' && d.decision) {
      const key = planKey(d.actions);
      const branch = [...told].reverse().flatMap((r) => r.branches).find((b) => planKey(b.plan) === key);
      gate = { actions: d.actions, decision: d.decision, mode: d.mode, ask: d.ask, branch };
      person = null;
    }
    if (e.type === 'approval' && d.state === 'approved') person = { actions: d.actions, by: d.by };
    if (e.type === 'action' && d.kind === 'apply' && d.ok) {
      const what = describeAction(d.call);
      const part = (plan: ActionCall[]) => plan.some((c) => actionKey(c) === actionKey(d.call));
      const no = (problem: string) => changes.push({ what, allowedBy: null, problem });
      if (!gate || !part(gate.actions)) no('no decision about this change');
      else if (!gate.branch) no('this plan was never rehearsed');
      else {
        const should = decide(gate.branch, gate.mode, gate.ask).decision;
        if (should !== gate.decision) no(`the policy says "${should.replace('_', ' ')}", the record says "${gate.decision.replace('_', ' ')}"`);
        else if (should === 'auto') changes.push({ what, allowedBy: 'policy' });
        else if (should === 'needs_approval' && person && part(person.actions)) changes.push({ what, allowedBy: 'person', by: person.by });
        else no(should === 'needs_approval' ? 'nobody approved it' : 'the policy does not allow it');
      }
    }
  }

  return { ok: brokenAt === null && differ.length === 0 && changes.every((c) => c.allowedBy !== null), entries: events.length, brokenAt, head: before, rehearsals: told.reduce((n, r) => n + r.rehearsals, 0), differ, changes };
}

/**
 * What if we had done something else? Runs a plan on the store as it was when the agents
 * rehearsed theirs. After an incident somebody always asks this, and usually nobody can tell.
 */
export function whatIf(events: JournalEvent[], key: string, plan: ActionCall[]): BranchResult | null {
  const s = events.filter((e) => e.type === 'snapshot' && (e.data as Snapshot).key === key).at(-1)?.data as Snapshot | undefined;
  return s ? (rehearse(s.world, [plan], { ...s.options, exclude: [], compare: false }).branches[0] ?? null) : null;
}

/**
 * A good forgery, to see what the check is worth: a plan that did not hold is made to look as if
 * it had, and every seal is calculated again.
 */
export function forge({ run, events }: IncidentRecord): IncidentRecord {
  const copy = structuredClone(events);
  const failed = (e: JournalEvent) => all(e.data as Told).slice(1).filter((b) => b.verdict !== 'fixes' && b.verdict !== 'invalid');
  const worth = copy.filter((e) => e.type === 'rehearsal' && failed(e).length > 0);
  // The best lie is about a plan that looked right for a while.
  const event = worth.find((e) => failed(e).some((b) => b.verdict === 'relapses')) ?? worth[0];
  if (event) {
    const b = failed(event).find((x) => x.verdict === 'relapses') ?? failed(event)[0]!;
    Object.assign(b, { verdict: 'fixes', timeToRecoverS: 40, relapseAtS: null, finalAlerts: [], finalDeficit: 0, strip: b.strip.replace(/./g, (_, i: number) => (i < 4 ? '1' : '0')) });
  }
  let before = FIRST;
  for (const e of copy) before = e.hash = seal(e, before);
  return { run, events: copy };
}
