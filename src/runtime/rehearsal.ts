/**
 * Rehearsal: try candidate fixes on forks of production and measure what happens.
 *
 * The model proposes; this module decides. A candidate plan is applied to a fork,
 * the fork is run forward over a horizon, and the result is compared with a fork
 * where nothing was done. Plans that only help briefly (a restart that masks a
 * leak) show up as relapses because the horizon is long enough to see them.
 *
 * A copy is never exactly production: traffic and speed are estimates. So a plan
 * that fixes the incident is run again on copies that are wrong on purpose, and a
 * plan that only works when the estimate is right loses to one that always works.
 *
 * Nothing here calls a model. Given the same world and plans it always returns
 * the same answer. Every branch of one rehearsal sees the same request noise, so
 * differences between branches come from the plans; that noise is not the noise
 * production will see, so the prediction can be off and has to be verified.
 */
import { ActionError, actionKey, applyAction, describeAction, everyStep, typedCall, validateAction, type ActionCall, type Tier } from '../world/actions.js';
import { ALERT_RULES, advance, applySkew, forkForRehearsal, pagingAlerts, skewOf, windowAvg, type ServiceId, type Skew, type World } from '../world/world.js';

export type Verdict = 'fixes' | 'relapses' | 'improves' | 'no_effect' | 'worsens' | 'unsafe' | 'invalid';

export interface BranchResult {
  id: number;
  plan: ActionCall[];
  label: string;
  /** Where the plan came from: proposed by an agent, or built by the rehearsal engine itself. */
  origin: 'proposed' | 'single' | 'composed' | 'minimized' | 'baseline' | 'comparison';
  /** True when no agent proposed one of its steps: it was found by trying the whole catalog. */
  searched: boolean;
  verdict: Verdict;
  /** Why the plan could not be rehearsed (invalid arguments, failed precondition). */
  error: string | null;
  maxTier: Tier;
  reversible: boolean;
  /** True when the plan contains a stopgap (degraded mode) instead of removing the cause. */
  containment: boolean;
  /** Something broken that the plan goes around without repairing it, such as the payment provider it moves away from. */
  leaves: string | null;
  /** Replicas added across all services: a rough cost of the plan. */
  addedReplicas: number;
  /** Seconds within the horizon during which at least one paging alert was firing. */
  badSeconds: number;
  /** Seconds after applying at which the last paging alert had cleared for good; null if it never did. */
  timeToRecoverS: number | null;
  /** Seconds after applying at which service broke again after a healthy stretch; null if it did not. */
  relapseAtS: number | null;
  /** Seconds within the horizon during which every paging objective was met (5s average, no alert delay). */
  healthySeconds: number;
  finalAlerts: string[];
  /** Every paging alert that fired at some point during the horizon. */
  alertsSeen: string[];
  /** Paging objectives at the end of the horizon (45s average). */
  after: Record<string, number>;
  /** Sum of normalized objective violations at the end of the horizon. 0 means every objective is met. */
  finalDeficit: number;
  ordersLost: number;
  /** Customer requests that failed within the horizon. For people to read, it does not decide anything. */
  failedRequests: number;
  /** badSeconds / horizon + finalDeficit, plus a large penalty for data loss. Lower is better. */
  loss: number;
  /** One character per ten simulated seconds: "1" while a paging alert was firing, "0" otherwise. */
  strip: string;
  /** How many copies the plan ran on: 1, or more when it was also run on copies that are wrong on purpose. */
  copies: number;
  /** On how many of those copies it fixed the incident. */
  held: number;
  /** What was different about the copies it failed on. */
  failedWith: string[];
}

export interface RehearsalReport {
  forkedAtT: number;
  horizonS: number;
  before: Record<string, number>;
  baseline: BranchResult;
  branches: BranchResult[];
  /** The plan picked for production, or null when nothing rehearsed well enough. */
  chosen: BranchResult | null;
  /**
   * What a plain restart would have done, when nobody proposed one. It is shown next to the
   * plans and never picked: a slow leak can look fixed for as long as the horizon lasts.
   */
  comparison: BranchResult | null;
  /**
   * Set when nothing that was proposed fixes the incident and the whole catalog was tried: how many
   * more steps there were, and how many copies it took. Only what helped is listed in `branches`.
   */
  searched: { steps: number; copies: number } | null;
  rehearsals: number;
  wallMs: number;
}

export interface RehearsalOptions {
  horizonS?: number;
  stableS?: number;
  maxPlanSize?: number;
  maxRehearsals?: number;
  actor?: string;
  /** Plan keys that were applied in production and did not hold. They are listed but never picked again. */
  exclude?: string[];
  /** How far the deliberately wrong copies are off (0.15 = 15%). 0 turns them off. */
  stress?: number;
  /** Error shared by every copy. Only the fidelity experiment sets it. */
  skew?: Skew | null;
  /** Also run a plain restart of the service the plan touches, for comparison. */
  compare?: boolean;
  /** Try every step of the catalog when nothing that was proposed fixes the incident. */
  search?: boolean;
}

const DEFAULTS = {
  horizonS: 480,
  stableS: 120,
  maxPlanSize: 5,
  maxRehearsals: 40,
  actor: 'dryrun-rehearsal',
  exclude: [] as string[],
  stress: 0.15,
  skew: null as Skew | null,
  compare: false,
  search: false,
};

/** The deliberately wrong copies. */
const STRESS: { what: string; skew: (off: number) => Skew }[] = [
  { what: 'more traffic', skew: (x) => skewOf({ traffic: 1 + x }) },
  { what: 'less traffic', skew: (x) => skewOf({ traffic: 1 - x }) },
  { what: 'slower services', skew: (x) => skewOf({ capacity: 1 - x }) },
  { what: 'a slower database and payment provider', skew: (x) => skewOf({ db: 1 - x, psp: 1 + x }) },
];
/** At most this many plans are run on the wrong copies. */
const MAX_STRESSED = 6;
/** Copies the search through the whole catalog may use, on top of `maxRehearsals`. */
const SEARCH_COPIES = 240;

const OBJECTIVE_RULES = ALERT_RULES.filter((r) => r.severity === 'page');

export function objectives(w: World, window: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of OBJECTIVE_RULES) out[r.id] = Math.round((windowAvg(w, r.series, window) ?? 0) * 1000) / 1000;
  return out;
}

export function deficit(values: Record<string, number>): number {
  let d = 0;
  for (const r of OBJECTIVE_RULES) {
    const v = values[r.id] ?? 0;
    if (r.op === '<') d += Math.max(0, r.threshold - v) / r.threshold;
    else d += Math.min(3, Math.max(0, v / r.threshold - 1)) / 3;
  }
  return Math.round(d * 10000) / 10000;
}

/** Two actions with the same conflict key cannot be part of one plan. */
export function conflictKey(c: ActionCall): string {
  const a = c.args ?? {};
  switch (c.name) {
    case 'scale_service':
      return `scale:${String(a.service)}`;
    case 'set_flag':
      return `flag:${String(a.flag)}`;
    case 'set_config':
      return `config:${String(a.service)}.${String(a.key)}`;
    case 'rollback_deploy':
    case 'deploy_version':
      return `deploy:${String(a.service)}`;
    default:
      return actionKey(c);
  }
}

/** A stopgap keeps the service up without removing the cause, so a human always has to follow up. */
export function isContainment(c: ActionCall): boolean {
  return c.name === 'set_flag' && c.args?.flag === 'checkout_degraded_mode' && c.args?.value === true;
}

/** What stays broken behind a plan that only goes around it, read from what production measured before the change. */
export function goesAround(w: World, plan: ActionCall[]): string | null {
  const from = w.flags.psp_provider;
  const switches = plan.some((c) => c.name === 'set_flag' && c.args?.flag === 'psp_provider' && c.args?.value !== from);
  if (!switches || plan.some((c) => c.name === 'rotate_secret')) return null;
  // The last seconds only: a longer average still holds the time before it broke.
  const ok = windowAvg(w, `psp.${from}.success_rate`, 5) ?? 1;
  return ok < 0.9 ? `the ${from} payment provider (${Math.round(ok * 100)}% of its calls succeed)` : null;
}

const PLAN_SEP = ' | ';

export function planKey(plan: ActionCall[]): string {
  return plan.map(actionKey).sort().join(PLAN_SEP);
}

/** A healthy stretch at least this long that ends again counts as a relapse, not as noise. */
const RELAPSE_AFTER_S = 15;

/** What was measured on one copy after the plan was applied, one entry per second. */
export interface Measured {
  /** Ids of the paging alerts that were firing. */
  paging: string[][];
  /** Whether every objective was met at that moment, without the delay alerts have. */
  healthy: boolean[];
  /** How far the objectives were missed at the end. 0 when all of them were met. */
  finalDeficit: number;
  ordersLost: number;
}

export interface JudgeOptions {
  /** How long the end of the run has to be free of alerts to count as recovered. */
  stableS: number;
  relapseAfterS: number;
  /** An unhealthy stretch shorter than this is noise, not a relapse. */
  blipS: number;
  /** Seconds per character of the strip. */
  bucketS: number;
}

type Judged = Pick<
  BranchResult,
  'verdict' | 'badSeconds' | 'timeToRecoverS' | 'relapseAtS' | 'healthySeconds' | 'finalAlerts' | 'alertsSeen' | 'finalDeficit' | 'ordersLost' | 'loss' | 'strip'
>;

/**
 * Turns measurements into a verdict. It does not know where they come from: the
 * simulator and copies of a real service (src/live) are judged by the same rules.
 */
export function judge(m: Measured, baseline: Judged | null, o: JudgeOptions): Judged {
  const horizonS = m.paging.length;
  const alertsSeen: string[] = [];
  const buckets = new Array<number>(Math.ceil(horizonS / o.bucketS)).fill(0);
  let bad = 0;
  let lastBad = 0;
  let healthySeconds = 0;
  let relapseAt: number | null = null;
  let streak = 0;
  let down = 0;
  for (let i = 1; i <= horizonS; i++) {
    const paging = m.paging[i - 1]!;
    if (paging.length > 0) {
      for (const id of paging) if (!alertsSeen.includes(id)) alertsSeen.push(id);
      buckets[Math.floor((i - 1) / o.bucketS)] = 1;
      bad += 1;
      lastBad = i;
    }
    // Alerts are slow and hide a fix that only holds briefly, so look at the service itself.
    if (m.healthy[i - 1]) {
      if (down >= o.blipS) streak = 0;
      down = 0;
      streak += 1;
      healthySeconds += 1;
    } else {
      down += 1;
      if (down === o.blipS && streak >= o.relapseAfterS && relapseAt === null) relapseAt = i - down + 1;
    }
  }
  const recovered = lastBad <= horizonS - o.stableS && m.finalDeficit === 0;
  const finalAlerts = m.paging[horizonS - 1] ?? [];
  const loss = Math.round((bad / horizonS + m.finalDeficit + (m.ordersLost > 0 ? 10 : 0)) * 10000) / 10000;

  let verdict: Verdict;
  if (!baseline) verdict = recovered ? 'fixes' : 'no_effect';
  else if (m.ordersLost > baseline.ordersLost) verdict = 'unsafe';
  else if (recovered) verdict = baseline.timeToRecoverS !== null && baseline.badSeconds <= bad ? 'no_effect' : 'fixes';
  else if (relapseAt !== null && healthySeconds >= baseline.healthySeconds + o.relapseAfterS) verdict = 'relapses';
  else if (loss < baseline.loss * 0.85 - 0.01) verdict = 'improves';
  else if (loss > baseline.loss * 1.1 + 0.02 || finalAlerts.some((a) => !baseline.finalAlerts.includes(a))) verdict = 'worsens';
  else verdict = 'no_effect';

  return {
    verdict,
    badSeconds: bad,
    // The first second without an alert, which is also what the monitor's "resolved" line in production marks.
    timeToRecoverS: recovered ? (lastBad === 0 ? 0 : lastBad + 1) : null,
    relapseAtS: recovered ? null : relapseAt,
    healthySeconds,
    finalAlerts,
    alertsSeen,
    finalDeficit: m.finalDeficit,
    ordersLost: m.ordersLost,
    loss,
    strip: buckets.join(''),
  };
}

type Opts = typeof DEFAULTS;

function runBranch(
  source: World,
  plan: ActionCall[],
  o: Opts,
  baseline: BranchResult | null,
  id: number,
  origin: BranchResult['origin'],
  wrongBy: Skew | null = null,
): BranchResult {
  const w = forkForRehearsal(source, 150, 0);
  if (o.skew) applySkew(w, o.skew);
  if (wrongBy) applySkew(w, wrongBy);
  const lostBefore = w.counters.ordersLost;
  const failedBefore = w.counters.requestsFailed;
  let maxTier: Tier = 1;
  let reversible = true;
  const result: BranchResult = {
    id,
    plan,
    label: plan.length === 0 ? 'do nothing' : plan.map(describeAction).join(' + '),
    origin,
    verdict: 'invalid',
    error: null,
    maxTier,
    reversible,
    searched: false,
    containment: plan.some(isContainment),
    leaves: goesAround(source, plan),
    addedReplicas: 0,
    badSeconds: 0,
    timeToRecoverS: null,
    relapseAtS: null,
    healthySeconds: 0,
    finalAlerts: [],
    alertsSeen: [],
    after: {},
    finalDeficit: 0,
    ordersLost: 0,
    failedRequests: 0,
    loss: 1e6,
    strip: '',
    copies: 1,
    held: 0,
    failedWith: [],
  };
  try {
    for (const call of plan) {
      const v = validateAction(call);
      maxTier = Math.max(maxTier, v.tier) as Tier;
      if (v.name === 'scale_service') {
        const cur = w.services[v.args.service as keyof typeof w.services].replicas;
        result.addedReplicas += Math.max(0, Number(v.args.replicas) - cur);
      }
      const res = applyAction(w, call, { actor: o.actor });
      if (res.undo === null) reversible = false;
    }
  } catch (e) {
    if (e instanceof ActionError) return { ...result, maxTier, reversible, addedReplicas: 0, error: e.message };
    throw e;
  }
  result.maxTier = maxTier;
  result.reversible = reversible;

  const m: Measured = { paging: [], healthy: [], finalDeficit: 0, ordersLost: 0 };
  for (let i = 0; i < o.horizonS; i++) {
    advance(w, 1);
    m.paging.push(pagingAlerts(w).map((a) => a.id));
    m.healthy.push(deficit(objectives(w, 5)) === 0);
  }
  result.after = objectives(w, 45);
  m.finalDeficit = deficit(result.after);
  m.ordersLost = w.counters.ordersLost - lostBefore;
  result.failedRequests = Math.round(w.counters.requestsFailed - failedBefore);
  Object.assign(result, judge(m, baseline, { stableS: o.stableS, relapseAfterS: RELAPSE_AFTER_S, blipS: 1, bucketS: 10 }));
  result.held = result.verdict === 'fixes' ? 1 : 0;
  return result;
}

/** Among plans that fix the incident: least risk first, then smallest, then fastest. */
export function saferFirst(a: BranchResult, b: BranchResult): number {
  return (
    Number(a.containment) - Number(b.containment) ||
    a.maxTier - b.maxTier ||
    Number(b.reversible) - Number(a.reversible) ||
    a.plan.length - b.plan.length ||
    a.addedReplicas - b.addedReplicas ||
    (a.timeToRecoverS ?? 1e9) - (b.timeToRecoverS ?? 1e9) ||
    a.id - b.id
  );
}

const helps = (b: BranchResult) => b.verdict === 'improves' || b.verdict === 'relapses';

/** Why a plan that works on every copy is not offered again. */
export const TRIED = 'already tried in production, where it did not hold';
/** The copy never showed what went wrong in production, so it cannot vouch for steps added to the same plan either. */
export const TRIED_PART = 'contains a plan that did not hold in production, and on the copy the added steps make no difference';
/**
 * Rehearses the proposed plans, then does what a model is bad at:
 *  - tries each distinct action on its own, so the effect of every step is known;
 *  - when nothing fixes the incident, extends the most helpful plan one action at a
 *    time (and tries pairs when no single action helps at all);
 *  - when that is not enough either, does the same with every other step of the catalog. A copy
 *    costs milliseconds, and the right step may be the one no agent thought of;
 *  - when a multi-step plan fixes it, drops the steps that turn out to be unnecessary.
 */
export function rehearse(world: World, plans: ActionCall[][], options: RehearsalOptions = {}): RehearsalReport {
  const o: Opts = { ...DEFAULTS, ...options };
  const started = performance.now();
  const before = objectives(world, 30);
  let nextId = 0;
  const baseline = runBranch(world, [], o, null, nextId++, 'baseline');
  const branches: BranchResult[] = [];
  const done = new Map<string, BranchResult>();
  const excluded = new Set(o.exclude);
  let budget = o.maxRehearsals;
  const budgetLeft = () => branches.length + 1 < budget;
  /** Steps of the catalog no agent proposed. */
  const unproposed = new Set<string>();

  /** The parts of a plan that were applied to production before, as a whole plan of their own, and did not hold. */
  const failedParts = (plan: ActionCall[]): ActionCall[][] =>
    o.exclude
      .map((key) => plan.filter((c) => key.split(PLAN_SEP).includes(actionKey(c))))
      .filter((part, i) => part.length > 0 && part.length < plan.length && planKey(part) === o.exclude[i]);
  const fixesAlone = (plan: ActionCall[]): boolean => runBranch(world, plan, o, baseline, -1, 'single').verdict === 'fixes';

  const run = (plan: ActionCall[], origin: BranchResult['origin']): BranchResult | null => {
    const key = planKey(plan);
    const prior = done.get(key);
    if (prior) return prior;
    if (!budgetLeft()) return null;
    let r = runBranch(world, plan, o, baseline, nextId++, origin);
    if (excluded.has(key)) r = { ...r, verdict: 'invalid', error: TRIED };
    else if (r.verdict === 'fixes' && failedParts(plan).some(fixesAlone)) r = { ...r, verdict: 'invalid', error: TRIED_PART };
    r.searched = plan.some((c) => unproposed.has(actionKey(c)));
    done.set(key, r);
    branches.push(r);
    return r;
  };

  // Deduplicate plans and collect the pool of distinct actions in proposal order.
  const pool: ActionCall[] = [];
  const poolSeen = new Set<string>();
  const proposed: ActionCall[][] = [];
  const planSeen = new Set<string>();
  for (const raw of plans) {
    const plan = raw.slice(0, o.maxPlanSize).map((c) => typedCall(world, c));
    if (plan.length === 0) continue;
    for (const c of plan) {
      const k = actionKey(c);
      if (!poolSeen.has(k)) {
        poolSeen.add(k);
        pool.push(c);
      }
    }
    const pk = planKey(plan);
    if (!planSeen.has(pk)) {
      planSeen.add(pk);
      proposed.push(plan);
    }
  }

  for (const plan of proposed) run(plan, 'proposed');
  for (const c of pool) run([c], 'single');

  const usable = (c: ActionCall) => {
    const single = done.get(planKey([c]));
    // An action that was tried alone in production can still be part of a larger plan.
    if (single && excluded.has(planKey([c]))) return true;
    return single?.verdict !== 'invalid' && single?.verdict !== 'unsafe';
  };
  const fixing = () => branches.filter((b) => b.verdict === 'fixes').sort(saferFirst);

  const byLoss = (a: BranchResult, b: BranchResult) => a.loss - b.loss || a.id - b.id;

  /** Coupled bottlenecks: no single scale-out helps until all of them are applied, so try steps of one kind as one step. */
  const together = (kind: (c: ActionCall) => string | null): void => {
    const kinds = new Map<string, ActionCall[]>();
    for (const c of pool.filter(usable)) {
      const k = kind(c);
      if (k === null) continue;
      const group = kinds.get(k) ?? [];
      if (!group.some((g) => conflictKey(g) === conflictKey(c))) group.push(c);
      kinds.set(k, group);
    }
    for (const group of kinds.values()) {
      if (group.length >= 2 && group.length <= o.maxPlanSize) run(group, 'composed');
    }
  };

  /** No single step helps (coupled bottlenecks): try pairs. */
  const bestPair = (): BranchResult | null => {
    const cands = pool.filter(usable).slice(0, 7);
    let best: BranchResult | null = null;
    for (let i = 0; i < cands.length; i++) {
      for (let j = i + 1; j < cands.length; j++) {
        if (conflictKey(cands[i]!) === conflictKey(cands[j]!)) continue;
        const r = run([cands[i]!, cands[j]!], 'composed');
        if (r && (r.verdict === 'fixes' || helps(r)) && (!best || r.loss < best.loss)) best = r;
      }
    }
    return best;
  };

  /** Extends a plan that helps, one action at a time, as long as that makes it better. */
  const extend = (from: BranchResult | null): void => {
    let current = from;
    while (current && current.verdict !== 'fixes' && current.plan.length < o.maxPlanSize && budgetLeft()) {
      const taken = new Set(current.plan.map(conflictKey));
      let best: BranchResult | null = null;
      for (const c of pool) {
        if (taken.has(conflictKey(c)) || !usable(c)) continue;
        const r = run([...current.plan, c], 'composed');
        if (!r || r.verdict === 'unsafe' || r.verdict === 'invalid') continue;
        const rank = (x: BranchResult) => (x.verdict === 'fixes' ? 0 : 1);
        if (
          !best ||
          rank(r) < rank(best) ||
          (rank(r) === rank(best) && (rank(r) === 0 ? saferFirst(r, best) < 0 : r.loss < best.loss))
        ) {
          best = r;
        }
      }
      if (!best || (best.verdict !== 'fixes' && best.loss >= current.loss - 0.005)) break;
      current = best;
    }
  };

  if (fixing().length === 0) together((c) => c.name);
  if (fixing().length === 0) extend(branches.filter(helps).sort(byLoss)[0] ?? bestPair());

  let searched: RehearsalReport['searched'] = null;
  if (o.search && fixing().length === 0 && baseline.timeToRecoverS === null) {
    const from = branches.length;
    budget += SEARCH_COPIES;
    const steps = everyStep(world).filter((c) => !poolSeen.has(actionKey(c)));
    for (const c of steps) unproposed.add(actionKey(c));
    for (const c of steps) run([c], 'single');
    pool.push(...steps);
    // Everything twice as large, and everything three times as large.
    if (fixing().length === 0) together((c) => (c.name === 'scale_service' ? String(Number(c.args.replicas) / world.services[c.args.service as ServiceId]!.replicas) : null));
    // The step that helps most is not always part of the fix.
    for (const start of branches.filter(helps).sort(byLoss).slice(0, 3)) if (fixing().length === 0) extend(start);
    searched = { steps: steps.length, copies: branches.length - from };
  }

  /** Drops steps the rehearsal shows are not needed: fewer changes in production is less risk. */
  const minimize = (plan: BranchResult | null): void => {
    let current = plan;
    while (current && current.plan.length > 1 && budgetLeft()) {
      let smaller: BranchResult | null = null;
      for (let i = 0; i < current.plan.length; i++) {
        const without = current.plan.filter((_, j) => j !== i);
        const r = run(without, 'minimized');
        if (r && r.verdict === 'fixes' && (!smaller || saferFirst(r, smaller) < 0)) smaller = r;
      }
      current = smaller;
    }
  };
  minimize(fixing()[0] ?? null);
  if (searched) for (const b of fixing().filter((x) => x.origin === 'composed').slice(0, 3)) minimize(b);
  let chosen: BranchResult | null = fixing()[0] ?? null;

  // Run the plans that work on copies that are wrong on purpose, safest plan first, until
  // one holds on all of them. The runner-up is always tested too: it is the next offer.
  let extra = 0;
  if (chosen && o.stress > 0) {
    const tested: BranchResult[] = [];
    for (const b of fixing().slice(0, MAX_STRESSED)) {
      for (const s of STRESS) {
        const r = runBranch(world, b.plan, o, baseline, b.id, b.origin, s.skew(o.stress));
        extra += 1;
        b.copies += 1;
        if (r.timeToRecoverS !== null && r.ordersLost <= baseline.ordersLost) b.held += 1;
        else b.failedWith.push(s.what);
      }
      tested.push(b);
      if (tested.length >= 2 && tested.some((t) => t.held === t.copies)) break;
    }
    chosen = tested.sort((a, b) => b.held - a.held || saferFirst(a, b))[0]!;
  }

  let comparison: BranchResult | null = null;
  const service = (chosen ?? branches[0])?.plan.map((c) => c.args?.service).find((s) => typeof s === 'string');
  if (o.compare && service) {
    const restart: ActionCall = { name: 'restart_service', args: { service } };
    if (!done.has(planKey([restart]))) {
      comparison = runBranch(world, [restart], o, baseline, nextId++, 'comparison');
      extra += 1;
    }
  }

  // What the search found no use for is counted, not listed.
  const close = new Set(branches.filter((b) => b.searched && helps(b)).sort((a, b) => a.loss - b.loss || a.id - b.id).slice(0, 4));

  return {
    forkedAtT: world.t,
    horizonS: o.horizonS,
    before,
    baseline,
    branches: branches.filter((b) => !b.searched || b.verdict === 'fixes' || close.has(b)),
    chosen,
    comparison,
    searched,
    rehearsals: branches.length + 1 + extra,
    wallMs: Math.round((performance.now() - started) * 10) / 10,
  };
}

/** The best plan that helps without fixing: used for containment when nothing fixes the incident. */
export function bestPartial(report: RehearsalReport): BranchResult | null {
  return report.branches.filter((b) => helps(b) && b.loss < report.baseline.loss * 0.85).sort((a, b) => a.loss - b.loss || saferFirst(a, b))[0] ?? null;
}
