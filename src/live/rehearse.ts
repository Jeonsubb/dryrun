/**
 * Rehearsal on real copies: a snapshot of the database, one process per plan, and
 * the requests production just got. The verdicts come from the same `judge` as in
 * the simulator.
 *
 * A copy starts with empty memory, so it may look healthier than production. That
 * is why every copy first has to show the incident. Only then is a plan applied to
 * it. A copy that never gets sick proves nothing and is left out, and when that
 * happens to the copy where nothing is done, there is no rehearsal at all.
 */
import path from 'node:path';
import { judge, saferFirst, type BranchResult, type Measured } from '../runtime/rehearsal.js';
import { describeAction, type ActionCall, type Tier } from '../world/actions.js';
import { LIVE_TIERS, type Target } from './target.js';
import { Load, deficitAt, firing, healthy, type Second } from './traffic.js';

export interface LiveOptions {
  horizonS: number;
  /** How long a copy gets to show the incident. */
  warmupS: number;
  replayMs: number;
  dir: string;
  firstPort: number;
  say: (line: string) => void;
  /** Called while the copies are being watched, with what each one has shown so far: 1 for a second with an alert. */
  watch?: (rows: { label: string; strip: string }[]) => void;
}

export interface LiveBranch extends BranchResult {
  pid: number | undefined;
  /** Seconds of traffic until this copy showed the incident. Null if it never did. */
  sickAfterS: number | null;
  /** What was measured on this copy, second by second, from the moment the plan was applied. */
  seconds: Second[];
}

export interface LiveReport {
  baseline: LiveBranch;
  branches: LiveBranch[];
  chosen: LiveBranch | null;
  copyMs: number;
  dbMb: number;
  wallS: number;
}

export const JUDGE = { stableS: 6, relapseAfterS: 3, blipS: 2, bucketS: 1 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function rehearseLive(production: Target, load: Load, plans: ActionCall[][], o: LiveOptions): Promise<LiveReport> {
  const t0 = performance.now();
  const alerts = firing(load.seconds, load.seconds.length - 1);
  const all: ActionCall[][] = [[], ...plans];
  const recording = load.record(o.replayMs);

  const copies = production.copyTo(all.map((_, i) => path.join(o.dir, `copy-${i}`)), o.firstPort);
  const copyMs = Math.round(performance.now() - t0);
  const loads: Load[] = [];
  try {
    await Promise.all(copies.map((c) => c.start()));
    o.say(`${copies.length} copies of the ${production.dbMb} MB database in ${copyMs} ms, one process each. Sending them the last ${o.replayMs / 1000} s of requests.`);
    for (const c of copies) loads.push(new Load(c.port, recording, o.replayMs));

    // Every copy has to show what production shows.
    const sickAfter = await Promise.all(
      loads.map(async (l) => {
        for (;;) {
          const i = l.seconds.length - 1;
          if (i >= 0 && firing(l.seconds, i).some((a) => alerts.includes(a))) return i + 1;
          if (i + 1 >= o.warmupS) return null;
          await sleep(100);
        }
      }),
    );
    if (sickAfter[0] === null) throw new Error('the copy never showed the incident, so a rehearsal would prove nothing. A person has to look at this one.');
    o.say(`${sickAfter.filter((s) => s !== null).length} of ${copies.length} copies show the incident after ${Math.max(...sickAfter.map((s) => s ?? 0))} s. Applying one plan to each and watching for ${o.horizonS} s.`);

    const pids = copies.map((c) => c.pid);
    const from = loads.map((l) => l.seconds.length);
    const applied = await Promise.all(
      copies.map(async (c, i) => {
        let reversible = true;
        try {
          for (const [k, call] of all[i]!.entries()) if ((await c.apply(call, `rehearsal:${k}`)).undo === null) reversible = false;
          return { reversible, error: null };
        } catch (e) {
          return { reversible, error: (e as Error).message };
        }
      }),
    );
    const label = (plan: ActionCall[]) => (plan.length === 0 ? 'do nothing' : plan.map(describeAction).join(' + '));
    while (loads.some((l, i) => l.seconds.length < from[i]! + o.horizonS)) {
      await sleep(100);
      o.watch?.(
        all.map((plan, i) => ({
          label: label(plan),
          strip: Array.from({ length: Math.min(o.horizonS, loads[i]!.seconds.length - from[i]!) }, (_, k) => (firing(loads[i]!.seconds, from[i]! + k).length > 0 ? '1' : '0')).join(''),
        })),
      );
    }

    let baseline: LiveBranch | null = null;
    const branches: LiveBranch[] = [];
    for (const [i, plan] of all.entries()) {
      const { seconds } = loads[i]!;
      const span = Array.from({ length: o.horizonS }, (_, k) => from[i]! + k);
      const m: Measured = {
        paging: span.map((k) => firing(seconds, k)),
        healthy: span.map((k) => healthy(seconds[k]!)),
        finalDeficit: deficitAt(seconds, span[span.length - 1]!),
        ordersLost: 0,
      };
      const j = judge(m, baseline, JUDGE);
      const error = applied[i]!.error ?? (sickAfter[i] === null ? 'this copy never showed the incident' : null);
      const branch: LiveBranch = {
        ...j,
        verdict: error ? 'invalid' : j.verdict,
        id: i,
        plan,
        label: label(plan),
        origin: i === 0 ? 'baseline' : 'proposed',
        error,
        maxTier: Math.max(1, ...plan.map((c) => LIVE_TIERS[c.name] ?? 3)) as Tier,
        reversible: applied[i]!.reversible,
        searched: false,
        containment: false,
        failedRequests: span.reduce((n, k) => n + seconds[k]!.total - seconds[k]!.ok, 0),
        leaves: null,
        addedReplicas: 0,
        after: {},
        copies: 1,
        held: !error && j.verdict === 'fixes' ? 1 : 0,
        failedWith: [],
        pid: pids[i],
        sickAfterS: sickAfter[i]!,
        seconds: span.map((k) => seconds[k]!),
      };
      if (i === 0) baseline = branch;
      else branches.push(branch);
    }
    return {
      baseline: baseline!,
      branches,
      chosen: branches.filter((b) => b.verdict === 'fixes').sort(saferFirst)[0] as LiveBranch | undefined ?? null,
      copyMs,
      dbMb: production.dbMb,
      wallS: Math.round((performance.now() - t0) / 100) / 10,
    };
  } finally {
    for (const l of loads) l.stop();
    await Promise.all(copies.map((c) => c.stop()));
    for (const c of copies) c.remove();
  }
}
