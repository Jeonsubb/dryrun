import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JUDGE } from '../src/live/rehearse.js';
import { Target } from '../src/live/target.js';
import { Load, firing, visitors, type Second } from '../src/live/traffic.js';
import { judge, type Measured } from '../src/runtime/rehearsal.js';

// The whole path with real processes is `npm run live -- --fault all --yes`. These are the parts below it.

let dir: string;
beforeEach(() => (dir = mkdtempSync(path.join(tmpdir(), 'dryrun-test-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const rows = (t: Target, sql: string) => {
  const db = new DatabaseSync(path.join(t.dir, 'shop.db'));
  try {
    return db.prepare(sql).all().map((r) => ({ ...r }));
  } finally {
    db.close();
  }
};

describe('a live target', () => {
  it('is copied with its data, and a change to the copy stays in the copy', async () => {
    const production = Target.create(path.join(dir, 'production'), 1, 500);
    const [copy, other] = production.copyTo([path.join(dir, 'a'), path.join(dir, 'b')], 2);
    expect(copy!.config).toEqual(production.config);
    await copy!.apply({ name: 'drop_index', args: { index: 'products_category_idx' } }, 'k');
    const index = "SELECT name FROM sqlite_master WHERE name = 'products_category_idx'";
    expect(rows(copy!, index)).toHaveLength(0);
    expect(rows(other!, index)).toHaveLength(1);
    expect(rows(production, index)).toHaveLength(1);
    expect(rows(other!, 'SELECT count(*) AS n FROM products')).toEqual([{ n: 500 }]);
  });

  it('applies a change once per key and can take it back', async () => {
    const t = Target.create(path.join(dir, 'production'), 1, 10);
    t.enqueueBroken();
    const move = { name: 'quarantine_message', args: { queue: 'orders', message_id: '1' } };
    const first = await t.apply(move, 'run-1:0');
    expect(rows(t, 'SELECT id FROM dead_letters')).toEqual([{ id: 1 }]);
    await t.apply(first.undo!, 'run-1:undo');
    expect(await t.apply(move, 'run-1:0')).toEqual(first);
    expect(rows(t, 'SELECT id FROM queue')).toEqual([{ id: 1 }]);
    expect(rows(t, 'SELECT id FROM dead_letters')).toEqual([]);
  });

  it('only offers actions that make sense right now', () => {
    const t = Target.create(path.join(dir, 'production'), 1, 10);
    expect(t.candidates().map((c) => c.name)).toEqual(['restart_service', 'set_config']);
    t.config = { ...t.config, release: '1.4.0', history: ['1.3.2'] };
    expect(t.candidates().map((c) => c.name)).toContain('rollback_deploy');
  });
});

describe('real traffic', () => {
  let server: Server;
  afterEach(() => server?.close());

  it('is the same for the same seed, and is replayed with the same gaps', async () => {
    expect(visitors(7, 50)).toEqual(visitors(7, 50));
    expect(visitors(7, 50)).not.toEqual(visitors(8, 50));

    const got: string[] = [];
    server = createServer((req, res) => {
      got.push(req.url!);
      res.end('{"queue_depth":0}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const plan = visitors(7, 50);
    const load = new Load((server.address() as AddressInfo).port, plan, 60_000);
    while (load.seconds.length < 3) await new Promise((r) => setTimeout(r, 50));
    const recorded = load.record(1500);
    load.stop();
    expect(load.seconds.every((s) => s.total > 0 && s.ok === s.total)).toBe(true);
    const start = plan.findIndex((q) => q.path === recorded[0]!.path && q.at >= 1000);
    const same = plan.slice(start, start + recorded.length);
    expect(recorded.map((q) => q.path)).toEqual(same.map((q) => q.path));
    for (const [i, q] of recorded.entries()) expect(q.at - recorded[0]!.at).toBeCloseTo(same[i]!.at - same[0]!.at, 6);
  });

  it('raises an alert after two bad windows, not after one bad second', () => {
    const good: Second = { ok: 60, total: 60, p95: 20, backlog: 0 };
    const bad: Second = { ...good, ok: 30 };
    const at = (seconds: Second[]) => firing(seconds, seconds.length - 1);
    expect(at([good, good, good, good, good])).toEqual([]);
    expect(at([good, good, good, good, bad])).toEqual([]);
    expect(at([good, good, good, bad, bad])).toEqual(['success']);
  });

  it('does not take one bad second for a relapse', () => {
    const measured = (service: string, alerts: string): Measured => ({
      healthy: [...service].map((c) => c === '.'),
      paging: [...alerts].map((c) => (c === '#' ? ['success'] : [])),
      finalDeficit: alerts.endsWith('#') ? 1 : 0,
      ordersLost: 0,
    });
    const nothing = judge(measured('####################', '####################'), null, JUDGE);
    // Healthy from the 3rd second, one bad second at the 8th, down for good from the 15th.
    const v = judge(measured('##.....#......######', '###.............####'), nothing, JUDGE);
    expect(v).toMatchObject({ verdict: 'relapses', relapseAtS: 15 });
  });
});
