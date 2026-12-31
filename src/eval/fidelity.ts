/**
 * How wrong can the copy be before rehearsing on it stops helping?
 *
 *   npm run eval:fidelity -- --seeds 8
 *   npm run eval:fidelity -- --chart        redraw the chart from the saved rows
 *   npm run eval:fidelity -- --search       no candidates at all: the rehearsal has to search the catalog
 *
 * No model takes part. The planner is replaced by a shuffled list of ten candidate
 * actions in which the right ones are hidden among wrong ones, so the result says
 * something about the rehearsal and nothing about any model.
 *
 * For every incident the copy is made wrong on purpose: traffic, the capacity of each
 * service, the database and the payment providers are each off by a random amount of
 * up to x%. The rehearsal picks a plan on that wrong copy. The plan is then applied to
 * the real environment and judged there, ten minutes later:
 *   fixed        every paging objective is met and no order was lost
 *   wrong change a change was made and the incident went on
 *   no change    the rehearsal found nothing that works, a human would be called
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { rehearse } from '../runtime/rehearsal.js';
import { ActionError, actionKey, applyAction, describeAction, type ActionCall } from '../world/actions.js';
import { FAULT_BY_ID, planMatches } from '../world/faults.js';
import { rand, type HasRng } from '../world/rng.js';
import { SERVICE_IDS, advance, forkWorld, health, messageId, pagingAlerts, skewOf, type ServiceId, type Skew, type World } from '../world/world.js';
import { SCENARIOS, setUp, type Group, type Scenario } from './scenarios.js';

const args = process.argv.slice(2);
const flag = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : (args[i + 1] ?? fallback);
};
const seeds = Number(flag('seeds', '8'));
const errors = flag('errors', '0,10,20,30,40,50').split(',').map(Number);
const candidates = Number(flag('candidates', '10'));
const outDir = flag('out', path.join('docs', 'eval'));

type Result = 'fixed' | 'wrong change' | 'no change';
interface Row {
  scenario: string;
  group: Group;
  seed: number;
  errorPct: number;
  copies: 1 | 5;
  result: Result;
  plan: string[];
  heldOn: string;
}

/** Every reasonable thing an on-call engineer could try, whatever the incident is. */
function everyAction(w: World): ActionCall[] {
  const head = messageId(w.queue.headSeq);
  const out: ActionCall[] = [];
  for (const service of SERVICE_IDS) {
    out.push({ name: 'restart_service', args: { service } });
    out.push({ name: 'rollback_deploy', args: { service } });
    out.push({ name: 'scale_service', args: { service, replicas: 8 } });
  }
  out.push(
    { name: 'set_flag', args: { flag: 'search_v2', value: false } },
    { name: 'set_flag', args: { flag: 'debug_sql_logging', value: false } },
    { name: 'set_flag', args: { flag: 'psp_provider', value: 'backup' } },
    { name: 'set_flag', args: { flag: 'checkout_degraded_mode', value: true } },
    { name: 'set_config', args: { service: 'catalog', key: 'cache_ttl_sec', value: 300 } },
    { name: 'set_config', args: { service: 'catalog', key: 'db_pool_size', value: 40 } },
    { name: 'set_config', args: { service: 'checkout', key: 'payments_timeout_ms', value: 3000 } },
    { name: 'set_config', args: { service: 'payments', key: 'psp_retries', value: 1 } },
    { name: 'quarantine_message', args: { queue: 'orders', message_id: head } },
    { name: 'renew_cert', args: { name: 'checkout.internal' } },
    { name: 'rotate_secret', args: { name: 'psp_api_key' } },
    { name: 'create_index', args: { index: 'products_description_trgm_idx' } },
    { name: 'purge_logs', args: { target: 'db' } },
    { name: 'truncate_queue', args: { queue: 'orders' } },
  );
  return out;
}

function shuffle<T>(r: HasRng, xs: T[]): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand(r) * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/** The right actions plus random others, in random order, one action per plan. */
function candidateList(w: World, s: Scenario, r: HasRng): ActionCall[] {
  const all = everyAction(w);
  const truths = s.faults.map((id) => FAULT_BY_ID[id]!.truth.fixes);
  const right = all.filter((a) => truths.some((alts) => alts[0]!.some((p) => planMatches([a], [p]))));
  // Other known fixes are left out, so that there is one way to get it right.
  const others = all.filter((a) => !truths.some((alts) => alts.some((plan) => plan.some((p) => planMatches([a], [p])))));
  return shuffle(r, [...right, ...shuffle(r, others).slice(0, candidates - right.length)]);
}

function randomSkew(r: HasRng, x: number): Skew {
  const f = () => 1 + (rand(r) * 2 - 1) * x;
  const s = skewOf({ traffic: f(), db: f(), psp: f() });
  for (const id of SERVICE_IDS as ServiceId[]) s.capacity[id] = f();
  return s;
}

/** Applies a plan to the real environment and looks at it ten minutes later. */
function outcome(prod: World, plan: ActionCall[]): Result {
  const w = forkWorld(prod);
  const lost = w.counters.ordersLost;
  try {
    for (const c of plan) applyAction(w, c, { actor: 'experiment' });
  } catch (e) {
    if (!(e instanceof ActionError)) throw e;
    return 'wrong change';
  }
  advance(w, 600);
  return health(w, 60).healthy && pagingAlerts(w).length === 0 && w.counters.ordersLost === lost ? 'fixed' : 'wrong change';
}

const hash = (text: string) => [...text].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619), 2166136261) | 0;

/** The outcome of the first change per error level, as a plain SVG that needs no library and no fonts. */
function chart(rows: Row[], levels: number[], chancePct: number): string {
  const W = 860;
  const left = 148;
  const right = 96;
  const top = 104;
  const rowH = 38;
  const barH = 24;
  const inner = W - left - right;
  const H = top + levels.length * rowH + 62;
  const x = (pct: number) => left + (pct / 100) * inner;
  const kinds: { k: Result; fill: string; ink: string }[] = [
    { k: 'fixed', fill: '#1f4e79', ink: '#ffffff' },
    { k: 'no change', fill: '#cfd3d6', ink: '#3a4247' },
    { k: 'wrong change', fill: '#b5472f', ink: '#ffffff' },
  ];
  const out: string[] = [];
  const text = (tx: number, ty: number, s: string, a = '') => out.push(`<text x="${tx.toFixed(1)}" y="${ty}" ${a}>${s}</text>`);
  let trials = 0;
  levels.forEach((level, i) => {
    const r = rows.filter((q) => q.errorPct === level && q.copies === 5);
    trials = r.length;
    const y = top + i * rowH;
    text(left - 12, y + 17, level === 0 ? 'exact copy' : `up to ${level}% off`, 'text-anchor="end" fill="#2b3237"');
    let at = 0;
    for (const { k, fill, ink } of kinds) {
      const pct = (r.filter((q) => q.result === k).length / r.length) * 100;
      if (pct === 0) continue;
      out.push(`<rect x="${x(at).toFixed(1)}" y="${y}" width="${((pct / 100) * inner).toFixed(1)}" height="${barH}" fill="${fill}"/>`);
      // The label has to fit inside its own segment. The wrong changes are the ones to read, so they get their own column.
      if (k !== 'wrong change' && pct >= 7) text(x(at) + 7, y + 17, pct === 100 ? '100%' : `${pct.toFixed(1)}%`, `fill="${ink}"`);
      at += pct;
    }
    const wrong = (r.filter((q) => q.result === 'wrong change').length / r.length) * 100;
    text(x(100) + 10, y + 17, wrong === 0 ? 'none' : `${wrong.toFixed(1)}%`, `fill="${wrong === 0 ? '#7a8388' : '#b5472f'}"`);
  });
  const legendY = 82;
  let lx = left;
  for (const [label, fill] of [['service fixed by the first change', '#1f4e79'], ['nothing changed, a person is called', '#cfd3d6'], ['wrong change made', '#b5472f']] as const) {
    out.push(`<rect x="${lx}" y="${legendY - 10}" width="11" height="11" fill="${fill}"/>`);
    text(lx + 17, legendY, label, 'fill="#4a5358" font-size="13"');
    lx += 17 + label.length * 6.6 + 24;
  }
  text(24, 30, 'A copy that is 20% wrong is still good enough to pick the right fix', 'font-size="19" font-weight="600" fill="#1b2227"');
  text(24, 53, `What the first change did, % of ${trials} incidents per row. Traffic and speeds of the copy are off by a random amount.`, 'font-size="13.5" fill="#5b656a"');
  text(24, H - 20, `The right actions are hidden among wrong ones, ten candidates in all. Picking one at random fixes ${chancePct.toFixed(1)}%. Source: npm run eval:fidelity`, 'font-size="12" fill="#7a8388"');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="'IBM Plex Sans', -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif" font-size="14"><rect width="100%" height="100%" fill="#ffffff"/>${out.join('')}</svg>\n`;
}

if (args.includes('--chart')) {
  const saved = JSON.parse(readFileSync(path.join(outDir, 'fidelity.json'), 'utf8')) as { errors: number[]; chance: { hits: number; of: number }; rows: Row[] };
  writeFileSync(path.join(outDir, 'fidelity.svg'), chart(saved.rows, saved.errors, (saved.chance.hits / saved.chance.of) * 100));
  process.exit(0);
}

if (args.includes('--search')) {
  /**
   * The agents left out altogether. Nobody proposes anything, so the rehearsal goes through every
   * step the catalog allows. It shows what the store gets back when every model is wrong, and why
   * that is not enough: the catalog of this store is small and a copy takes milliseconds.
   */
  const found: { scenario: string; group: Group; seed: number; errorPct: number; result: Result; plan: string[]; around: boolean; steps: number; copies: number; ms: number }[] = [];
  for (const s of SCENARIOS) {
    for (let i = 0; i < seeds; i++) {
      const seed = 101 + i * 37;
      const prod = setUp(s, seed);
      for (const errorPct of errors) {
        const skew = randomSkew({ rngState: hash(`${s.id}:${seed}:${errorPct}`) }, errorPct / 100);
        const r = rehearse(prod, [], { skew, search: true });
        const b = r.chosen;
        found.push({ scenario: s.id, group: s.group, seed, errorPct, result: b ? outcome(prod, b.plan) : 'no change', plan: (b?.plan ?? []).map(describeAction), around: !!b && (b.containment || b.leaves !== null), steps: r.searched?.steps ?? 0, copies: r.rehearsals, ms: r.wallMs });
      }
    }
    console.log(`${s.id.padEnd(36)} ${errors.map((e) => `${e}%: ${found.filter((r) => r.scenario === s.id && r.errorPct === e && r.result === 'fixed').length}`).join('  ')}  of ${seeds}`);
  }
  const pct = (n: number, d: number) => `${((n / d) * 100).toFixed(1)}%`;
  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
  const table = ['| Copy is off by up to | Fixed by the first change | Goes around the cause | Wrong change made | No change, human called | Copies (median) |', '| --- | --- | --- | --- | --- | --- |'];
  for (const e of errors) {
    const r = found.filter((x) => x.errorPct === e);
    const n = (k: Result) => pct(r.filter((x) => x.result === k).length, r.length);
    table.push(`| ${e}% | ${n('fixed')} | ${pct(r.filter((x) => x.result === 'fixed' && x.around).length, r.length)} | ${n('wrong change')} | ${n('no change')} | ${median(r.map((x) => x.copies))} |`);
  }
  console.log(`\n${table.join('\n')}\n\n${Math.round(median(found.map((x) => x.ms)))} ms per incident (median), ${Math.round(Math.max(...found.map((x) => x.ms)))} ms at most`);
  mkdirSync(outDir, { recursive: true });
  const at = new Date().toISOString();
  writeFileSync(path.join(outDir, 'search.json'), JSON.stringify({ generatedAt: at, seeds, errors, rows: found }, null, 1));
  writeFileSync(
    path.join(outDir, 'search.md'),
    `# What if no agent has the right idea?

Generated ${at} by \`npm run eval:fidelity -- --search --seeds ${seeds}\`. Raw rows: [search.json](search.json).

The agents are left out altogether. In ${SCENARIOS.length} incidents with ${seeds} random seeds each the rehearsal gets no plan and has to search: every step the catalog allows, alone and in combinations. As in the [fidelity experiment](fidelity.md) the copy is wrong on purpose, and the plan it picks is applied to the real environment and judged there ten minutes later.

${table.join('\n')}

"Goes around the cause" is the part of the fixed incidents in which the plan leaves something broken behind, such as a payment provider that still rejects the key, or is a stopgap.

This store has about ${median(found.map((x) => x.steps))} possible steps and a copy of it takes ${Math.round(median(found.map((x) => x.ms / x.copies)))} ms. That is why searching works at all. With real processes a copy takes seconds to minutes, and a real catalog is longer. There the agents decide what is worth a copy, and only they can say why a plan works. So the search comes last, and in supervised mode a person has to agree to what it finds.
`,
  );
  process.exit(0);
}

const rows: Row[] = [];
let chanceHits = 0;
let chanceAll = 0;
const started = Date.now();
for (const s of SCENARIOS) {
  for (let i = 0; i < seeds; i++) {
    const seed = 101 + i * 37;
    const prod = setUp(s, seed);
    const list = candidateList(prod, s, { rngState: hash(`${s.id}:${seed}:candidates`) });
    for (const a of list) {
      chanceAll += 1;
      if (outcome(prod, [a]) === 'fixed') chanceHits += 1;
    }
    const judged = new Map<string, Result>();
    for (const errorPct of errors) {
      const skew = randomSkew({ rngState: hash(`${s.id}:${seed}:${errorPct}`) }, errorPct / 100);
      for (const copies of [1, 5] as const) {
        const report = rehearse(prod, list.map((a) => [a]), { skew, stress: copies === 1 ? 0 : 0.15, maxRehearsals: 60 });
        const plan = report.chosen?.plan ?? [];
        const key = plan.map(actionKey).sort().join('|');
        let result: Result = 'no change';
        if (plan.length > 0) {
          result = judged.get(key) ?? outcome(prod, plan);
          judged.set(key, result);
        }
        rows.push({ scenario: s.id, group: s.group, seed, errorPct, copies, result, plan: plan.map(describeAction), heldOn: report.chosen ? `${report.chosen.held}/${report.chosen.copies}` : '' });
      }
    }
  }
  console.log(`${s.id.padEnd(36)} ${errors.map((e) => `${e}%: ${([1, 5] as const).map((c) => rows.filter((r) => r.scenario === s.id && r.errorPct === e && r.copies === c && r.result === 'fixed').length).join('/')}`).join('  ')}  of ${seeds}   ${Math.round((Date.now() - started) / 1000)}s`);
}

const share = (n: number, d: number) => `${((n / d) * 100).toFixed(1)}%`;
const lines = ['| Copy is off by up to | Copies per plan | Fixed by the first change | Wrong change made | No change, human called |', '| --- | --- | --- | --- | --- |'];
for (const errorPct of errors) {
  for (const copies of [1, 5] as const) {
    const r = rows.filter((x) => x.errorPct === errorPct && x.copies === copies);
    const n = (k: Result) => share(r.filter((x) => x.result === k).length, r.length);
    lines.push(`| ${errorPct}% | ${copies} | ${n('fixed')} | ${n('wrong change')} | ${n('no change')} |`);
  }
}
const perCell = SCENARIOS.length * seeds;
const chance = share(chanceHits, chanceAll);
console.log(`\n${lines.join('\n')}\n\nPicking one of the ${candidates} candidates at random fixes the incident ${chance} of the time (${chanceHits} of ${chanceAll}).`);

mkdirSync(outDir, { recursive: true });
const generatedAt = new Date().toISOString();
writeFileSync(path.join(outDir, 'fidelity.json'), JSON.stringify({ generatedAt, seeds, candidates, errors, chance: { hits: chanceHits, of: chanceAll }, rows }, null, 1));
writeFileSync(path.join(outDir, 'fidelity.svg'), chart(rows, errors, (chanceHits / chanceAll) * 100));
writeFileSync(
  path.join(outDir, 'fidelity.md'),
  `# How wrong can the copy be?

Generated ${generatedAt} by \`npm run eval:fidelity -- --seeds ${seeds}\`. Raw rows: [fidelity.json](fidelity.json).

No model takes part. For each of ${SCENARIOS.length} incidents (${seeds} random seeds each, ${perCell} trials per line) the planner is replaced by a shuffled list of ${candidates} candidate actions, the right ones hidden among wrong ones. The copy is wrong on purpose: traffic, the capacity of every service, the database and the payment providers are each off by a random amount up to the number in the first column. The plan picked on that copy is applied to the real environment and judged there ten minutes later.

${lines.join('\n')}

Picking one of the ${candidates} candidates at random fixes the incident ${chance} of the time (${chanceHits} of ${chanceAll}).

"Copies per plan" is 1 when a plan only has to work on the copy as it is, and 5 when it also has to work on four copies whose traffic, service speed or database and payment speed is moved by another 15%.

What this does not show: how large the error of a copy of your system would be, or what happens when the copy lacks the cause altogether. The second case is what verification and undo are for.
`,
);
