/**
 * One incident on a real service, start to finish.
 *
 *   npm run live -- --fault leak        (or coupon, index, poison, all)
 *
 * Starts a shop with real traffic, breaks it, rehearses every action the catalog
 * offers on real copies, applies the one that held, and checks it in production.
 * No model takes part: this is about the half of Dryrun that must not be wrong.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { decide, type Mode } from '../runtime/policy.js';
import { describeAction } from '../world/actions.js';
import { rehearseLive, JUDGE, type LiveBranch } from './rehearse.js';
import { Target } from './target.js';
import { Load, RULES, firing, visitors } from './traffic.js';

const args = process.argv.slice(2);
const opt = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : (args[i + 1] ?? fallback);
};
const RPS = Number(opt('rps', '60'));
const PRODUCTS = Number(opt('products', '600000'));
const HORIZON_S = Number(opt('horizon', '24'));
const mode = opt('mode', 'supervised') as Mode;
const out = opt('out', '');

const FAULTS: Record<string, { title: string; inject: (p: Target) => Promise<unknown> }> = {
  leak: { title: 'release 1.4.0 forgets to give database connections back when a search finds nothing', inject: (p) => p.apply({ name: 'deploy_version', args: { service: 'shop', version: '1.4.0' } }, 'fault') },
  coupon: { title: 'release 1.5.0 crashes on every order without a coupon', inject: (p) => p.apply({ name: 'deploy_version', args: { service: 'shop', version: '1.5.0' } }, 'fault') },
  index: { title: 'a cleanup script dropped the index that search needs', inject: (p) => p.apply({ name: 'drop_index', args: { index: 'products_category_idx' } }, 'fault') },
  poison: { title: 'an order that the worker cannot read blocks the queue', inject: async (p) => p.enqueueBroken() },
};

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: number, s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const started = performance.now();
const say = (s: string) => console.log(`${paint(90, `${((performance.now() - started) / 1000).toFixed(1).padStart(6)}s`)}  ${s}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function outcome(b: LiveBranch): string {
  if (b.verdict === 'fixes') return paint(32, `fixed after ${b.timeToRecoverS} s`);
  if (b.verdict === 'relapses') return paint(31, `better for a moment, broken again after ${b.relapseAtS} s`);
  if (b.verdict === 'invalid') return paint(90, `not usable: ${b.error}`);
  return paint(31, { no_effect: 'still broken', improves: 'better, still broken', worsens: 'worse', unsafe: 'loses orders' }[b.verdict as 'no_effect']);
}

/** The comparison table. On a terminal it is drawn again every second while the copies are being watched. */
let drawn = 0;
function table(rows: { label: string; strip: string; outcome?: string }[]): void {
  const width = Math.max(...rows.map((r) => r.label.length));
  const marks = (s: string) => [...s].map((c) => (c === '1' ? paint(31, '#') : paint(32, '.'))).join('') + ' '.repeat(HORIZON_S - s.length);
  if (drawn > 0) process.stdout.write(`\x1b[${drawn}A`);
  else console.log('');
  for (const r of rows) console.log(`${drawn > 0 ? '\x1b[2K' : ''}         ${r.label.padEnd(width)}  ${marks(r.strip)}  ${r.outcome ?? ''}`);
  drawn = rows.length;
  if (rows.every((r) => r.outcome)) {
    drawn = 0;
    console.log(`         ${''.padEnd(width)}  ${paint(90, 'one character per second, # = an alert is firing')}\n`);
  }
}

async function incident(id: string): Promise<Record<string, unknown>> {
  const fault = FAULTS[id]!;
  const dir = mkdtempSync(path.join(tmpdir(), 'dryrun-live-'));
  const port = 20_000 + ((process.pid * 7 + Object.keys(FAULTS).indexOf(id) * 40) % 30_000);
  const production = Target.create(path.join(dir, 'production'), port, PRODUCTS);
  await production.start();
  const load = new Load(port, visitors(42, RPS), 60_000);
  const now = () => load.seconds.length;
  const alerts = () => firing(load.seconds, now() - 1);
  const names = (ids: string[]) => ids.map((a) => RULES.find((r) => r.id === a)!.title).join('; ');
  const until = async (done: () => boolean, maxS: number) => {
    const end = now() + maxS;
    while (now() < end) {
      if (done()) return true;
      await sleep(50);
    }
    return done();
  };
  try {
    say(`production: process ${production.pid}, ${production.dbMb} MB database, ${RPS} requests per second`);
    await until(() => now() >= 6, 10);
    if (alerts().length > 0) throw new Error(`production is not healthy to begin with (${names(alerts())}). This machine may be too busy.`);
    await fault.inject(production);
    say(`broken on purpose: ${fault.title}`);
    if (!(await until(() => alerts().length > 0, 60))) throw new Error('no alert fired within a minute');
    say(paint(31, `ALERT  ${names(alerts())}`));

    const plans = production.candidates().map((c) => [c]);
    const report = await rehearseLive(production, load, plans, { horizonS: HORIZON_S, warmupS: 25, replayMs: 10_000, dir, firstPort: port + 1, say, ...(process.stdout.isTTY ? { watch: table } : {}) });
    table([report.baseline, ...report.branches].map((b) => ({ label: b.label, strip: b.strip, outcome: outcome(b) })));

    const base = { fault: id, title: fault.title, startedAt: new Date().toISOString(), rps: RPS, products: PRODUCTS, dbMb: report.dbMb, copyMs: report.copyMs, rehearsalS: report.wallS, baseline: report.baseline, branches: report.branches };
    if (!report.chosen) {
      say('nothing in the catalog holds. A person has to look at this one.');
      return { ...base, applied: null };
    }
    const { chosen } = report;
    const gate = decide(chosen, mode);
    say(`best plan: ${chosen.label} (tier ${chosen.maxTier}, ${chosen.reversible ? 'can be undone' : 'cannot be undone'})`);
    if (gate.decision !== 'auto') {
      let yes = args.includes('--yes');
      if (!yes && process.stdin.isTTY) {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        yes = /^y/i.test(await rl.question(`         ${gate.reasons.join('; ')}. Apply it to production? [y/N] `));
        rl.close();
      }
      if (!yes) {
        say(`not applied: ${gate.reasons.join('; ')}`);
        return { ...base, applied: null, decision: gate };
      }
    }

    const at = now();
    const undo = [];
    for (const [i, call] of chosen.plan.entries()) undo.unshift((await production.apply(call, `incident:${i}`)).undo);
    say(`applied to production: ${chosen.label}`);
    let lastBad = at;
    let seen = at;
    const budget = Math.round(chosen.timeToRecoverS! * 1.5 + 15);
    const recovered = await until(() => {
      for (; seen < now(); seen++) if (firing(load.seconds, seen).length > 0) lastBad = seen + 1;
      return now() - lastBad >= JUDGE.stableS;
    }, budget);
    const actual = recovered ? (lastBad === at ? 0 : lastBad - at + 1) : null;
    if (recovered) say(paint(32, `production is healthy again after ${actual} s (the copy said ${chosen.timeToRecoverS} s)`));
    else {
      say(paint(31, `production did not follow the copy within ${budget} s: ${names(alerts())}`));
      for (const u of undo) if (u) say(`undone: ${(await production.apply(u, `undo:${describeAction(u)}`)).detail}`);
    }
    return { ...base, applied: chosen.label, decision: gate, predictedS: chosen.timeToRecoverS, actualS: actual, seconds: load.seconds };
  } finally {
    load.stop();
    await production.stop();
    production.remove();
  }
}

const wanted = opt('fault', 'leak');
const ids = wanted === 'all' ? Object.keys(FAULTS) : [wanted];
if (ids.some((i) => !FAULTS[i])) {
  console.error(`Unknown fault. Choose one of: ${Object.keys(FAULTS).join(', ')}, all`);
  process.exit(1);
}
let failed = false;
for (const id of ids) {
  const result = await incident(id);
  if (result.applied && result.actualS === null) failed = true;
  if (out) {
    mkdirSync(out, { recursive: true });
    writeFileSync(path.join(out, `${id}.json`), `${JSON.stringify(result, null, 1)}\n`);
  }
  console.log('');
}
process.exit(failed ? 1 : 0);
