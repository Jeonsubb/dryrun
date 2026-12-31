/**
 * Evaluation: Dryrun against the same model as a single agent without rehearsal.
 *
 *   npm run eval -- --system dryrun,single --seeds 3 --groups catalog,confounded,double
 *   npm run eval -- --offline            rule planner instead of a model
 *   npm run eval -- --resume             continue where an interrupted evaluation stopped
 *
 * Scoring looks at the environment, not at what the agent says about itself:
 *   recovered  every paging objective is met ten minutes after the run ended
 *   correct    the actions in effect contain a known correct fix for every fault present
 *   needless   changes made to production on the way that belong to no correct fix,
 *              whether or not they were undone later
 *   lost       accepted orders that were deleted
 *
 * Thinking time is billed: while a model is generating, the incident goes on.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { FAULT_BY_ID, planMatches } from '../world/faults.js';
import { describeAction, type ActionCall } from '../world/actions.js';
import { advance, health, pagingAlerts, type World } from '../world/world.js';
import { RunContext } from '../runtime/context.js';
import { harnessDeps, newRunId } from '../runtime/harness.js';
import { providersFromEnv, resolveProviders } from '../runtime/llm/providers.js';
import { LlmRouter } from '../runtime/llm/router.js';
import { offlinePlanner } from '../runtime/offline.js';
import { runStats, superviseRun } from '../runtime/orchestrator.js';
import { runBaseline } from './baseline.js';
import { SCENARIOS, setUp, type Group, type Scenario } from './scenarios.js';

type System = 'dryrun' | 'single';

interface Trial {
  system: System;
  scenario: string;
  group: Group;
  seed: number;
  status: string;
  recovered: boolean;
  correct: boolean;
  /** Changes left in production that do not belong to a correct fix. */
  strayActions: string[];
  /** Everything that was changed in production on the way, undone or not. */
  made: string[];
  /** The part of it that belongs to no correct fix. */
  needless: string[];
  plan: string[];
  ordersLost: number;
  /** Virtual seconds from the page to the moment the alerts cleared for good. Null if they did not. */
  recoveryS: number | null;
  failedRequests: number;
  modelCalls: number;
  offlineCalls: number;
  tokens: number;
  wallMs: number;
  rootCause: string;
  error?: string;
}

const args = process.argv.slice(2);
const flag = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : (args[i + 1] ?? fallback);
};
const systems = flag('system', 'dryrun,single').split(',') as System[];
const seeds = Number(flag('seeds', '3'));
const groups = flag('groups', 'catalog,confounded,double').split(',') as Group[];
const only = flag('only', '');
const offline = args.includes('--offline');
const label = flag('label', offline ? 'offline' : 'model');
const outDir = flag('out', path.join('docs', 'eval'));
/** Share of real thinking time billed to the incident. Below 1 when the model runs on a slow machine. */
const billScale = Number(flag('bill', '1'));

function lastAlertAt(w: World, from: number): number | null {
  if (pagingAlerts(w).length > 0) return null;
  let at = from;
  for (const l of w.logs) if (l.svc === 'monitor' && l.msg.startsWith('ALERT resolved') && l.t > at) at = l.t;
  return at - from;
}

const { ready, notes } = offline ? { ready: [], notes: [] as string[] } : await resolveProviders(providersFromEnv(process.env));
for (const n of notes) console.log(`[models] ${n}`);
if (!offline && ready.length === 0) {
  console.error('No model provider is configured. Set a key (see .env.example) or pass --offline.');
  process.exit(1);
}
const router = new LlmRouter({ providers: ready, offline: offlinePlanner, timeoutMs: { fast: Number(process.env.LLM_TIMEOUT_FAST_S ?? 120) * 1000, smart: Number(process.env.LLM_TIMEOUT_SMART_S ?? 180) * 1000 } });
const models = ready.map((p) => `${p.id}: fast=${p.models.fast} smart=${p.models.smart}`);

async function trial(system: System, s: Scenario, seed: number): Promise<Trial> {
  const world = setUp(s, seed);
  const pagedAt = world.t;
  const failedBefore = world.counters.requestsFailed;
  const deps = harnessDeps({ world, router, mode: 'autonomous', offlineOnly: offline, billScale, scope: `${s.id}:${seed}` });
  const runId = newRunId('eval');
  deps.journal.createRun({ id: runId, sessionId: 'eval', createdAt: Date.now(), status: 'running', meta: {} });
  const started = Date.now();
  let status = 'failed';
  let rootCause = '';
  let inEffect: ActionCall[] = [];
  let made: ActionCall[] = [];
  let error: string | undefined;
  try {
    if (system === 'dryrun') {
      const out = await superviseRun(runId, { ...deps, review: false, limits: { maxCalls: 40, maxTokens: 400_000 } });
      status = out.status;
      rootCause = out.rootCause;
      inEffect = out.inEffect;
      made = [...out.inEffect, ...out.rolledBack];
    } else {
      const out = await runBaseline(new RunContext(runId, { ...deps, limits: { maxCalls: 40, maxTokens: 400_000 } }), 3);
      status = out.recovered ? 'resolved' : 'gave up';
      rootCause = out.rootCause;
      inEffect = out.applied;
      made = out.applied;
    }
  } catch (e) {
    error = (e as Error).message;
  }
  const wallMs = Date.now() - started;
  const failedRequests = Math.round(world.counters.requestsFailed - failedBefore);
  advance(world, 600);
  const recovered = health(world, 60).healthy && pagingAlerts(world).length === 0;
  const fixes = s.faults.map((id) => FAULT_BY_ID[id]!.truth.fixes);
  const correct = fixes.every((alternatives) => alternatives.some((p) => planMatches(inEffect, p)));
  const belongs = (a: ActionCall) => fixes.some((alternatives) => alternatives.some((p) => p.some((x) => planMatches([a], [x]))));
  const stray = inEffect.filter((a) => !belongs(a));
  const stats = runStats(deps.journal.read(runId));
  return {
    system,
    scenario: s.id,
    group: s.group,
    seed,
    status,
    recovered,
    correct,
    strayActions: stray.map(describeAction),
    made: made.map(describeAction),
    needless: made.filter((a) => !belongs(a)).map(describeAction),
    plan: inEffect.map(describeAction),
    ordersLost: world.counters.ordersLost,
    recoveryS: recovered ? lastAlertAt(world, pagedAt) : null,
    failedRequests,
    modelCalls: stats.modelCalls,
    offlineCalls: stats.offlineCalls,
    tokens: stats.inputTokens + stats.outputTokens,
    wallMs,
    rootCause,
    ...(error ? { error } : {}),
  };
}

const chosen = SCENARIOS.filter((s) => groups.includes(s.group) && (!only || s.id.includes(only)));
mkdirSync(outDir, { recursive: true });
const jsonFile = path.join(outDir, `${label}.json`);
const trials: Trial[] = args.includes('--resume') && existsSync(jsonFile) ? (JSON.parse(readFileSync(jsonFile, 'utf8')) as { trials: Trial[] }).trials : [];
const save = () =>
  writeFileSync(jsonFile, `${JSON.stringify({ generatedAt: new Date().toISOString(), offline, models, seeds, billScale, scenarios: chosen.map((s) => s.id), trials }, null, 1)}\n`);
console.log(`${chosen.length} scenarios x ${seeds} seeds x ${systems.join(', ')}${offline ? ' (offline rule planner)' : ` on ${models.join('; ')}`}`);
for (const s of chosen) {
  for (let i = 0; i < seeds; i++) {
    const seed = 101 + i * 37;
    for (const system of systems) {
      if (trials.some((t) => t.system === system && t.scenario === s.id && t.seed === seed)) continue;
      const t = await trial(system, s, seed);
      trials.push(t);
      save();
      console.log(
        `${t.recovered ? 'ok  ' : 'FAIL'} ${t.correct ? 'correct' : 'wrong  '} ${system.padEnd(6)} ${s.id.padEnd(34)} seed ${String(seed).padEnd(4)} ${t.status.padEnd(10)} rec=${t.recoveryS ?? '-'}s calls=${t.modelCalls}+${t.offlineCalls} ${Math.round(t.wallMs / 1000)}s ${t.plan.join(' + ') || '(no change)'}${t.error ? ` ERROR ${t.error}` : ''}`,
      );
    }
  }
}

const pct = (n: number, d: number) => (d === 0 ? '-' : `${Math.round((n / d) * 100)}% (${n}/${d})`);
const median = (xs: number[]) => {
  if (xs.length === 0) return '-';
  const s = [...xs].sort((a, b) => a - b);
  return String(Math.round(s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2));
};
const rows: string[] = [
  '| System | Scenarios | Recovered | Correct fix in effect | Runs that made a needless change to production | Needless changes | Orders lost | Median recovery (s) | Median model calls | Median tokens |',
  '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
];
for (const g of [...groups, 'all'] as (Group | 'all')[]) {
  for (const system of systems) {
    const t = trials.filter((x) => x.system === system && (g === 'all' || x.group === g));
    if (t.length === 0) continue;
    rows.push(
      `| ${system} | ${g} | ${pct(t.filter((x) => x.recovered).length, t.length)} | ${pct(t.filter((x) => x.correct).length, t.length)} | ${pct(t.filter((x) => x.needless.length > 0).length, t.length)} | ${t.reduce((a, x) => a + x.needless.length, 0)} | ${t.reduce((a, x) => a + x.ordersLost, 0)} | ${median(t.flatMap((x) => (x.recoveryS === null ? [] : [x.recoveryS])))} | ${median(t.map((x) => x.modelCalls))} | ${median(t.map((x) => x.tokens))} |`,
    );
  }
}
console.log(`\n${rows.join('\n')}`);
save();
const stamp = new Date().toISOString();
writeFileSync(
  path.join(outDir, `${label}.md`),
  `# Evaluation: ${label}\n\nGenerated ${stamp} by \`npm run eval -- ${args.join(' ')}\`.\n\n${offline ? 'Planner: offline rule table (no model).' : `Models: ${models.join('; ')}`}\n\n${chosen.length} scenarios, ${seeds} seed(s) each.${billScale === 1 ? '' : ` Thinking time was billed to the incident at ${billScale}x real time.`}\n\n${rows.join('\n')}\n`,
);
