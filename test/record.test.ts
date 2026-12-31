import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SCENARIOS, setUp } from '../src/eval/scenarios.js';
import type { JournalEvent } from '../src/runtime/journal.js';
import { checkRecord, forge, whatIf, type IncidentRecord } from '../src/runtime/record.js';
import { canonical, FIRST, seal, sha256 } from '../src/runtime/seal.js';
import { SqliteJournal } from '../src/server/sqlite-journal.js';
import { brokenWorld, runOn } from './helpers.js';

const recordOf = ({ events, journal }: Awaited<ReturnType<typeof runOn>>): IncidentRecord => ({ run: journal.getRun(events[0]!.runId)!, events });
/** What somebody does who wants an edit to go unnoticed: number the entries and calculate the seals again. */
const reseal = (r: IncidentRecord): IncidentRecord => {
  let before = FIRST;
  return { ...r, events: r.events.map((e, i) => ({ ...e, seq: i + 1 })).map((e) => ({ ...e, hash: (before = seal(e, before)) })) };
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const edit = (r: IncidentRecord, which: (e: JournalEvent) => boolean, change: (data: any) => void): IncidentRecord => {
  const copy = structuredClone(r);
  const e = copy.events.find(which);
  if (!e) throw new Error('nothing to edit');
  change(e.data);
  return copy;
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const data = (e: JournalEvent) => e.data as any;

describe('seals', () => {
  it('computes the same SHA-256 as Node, at every length around a block', () => {
    for (let n = 0; n < 200; n++) {
      const text = 'é가😀'.repeat(n % 5) + 'x'.repeat(n);
      expect(sha256(text)).toBe(createHash('sha256').update(text).digest('hex'));
    }
  });

  it('does not depend on the order of keys or on fields that are not there', () => {
    expect(canonical({ b: [1, { d: null, c: 'x' }], a: undefined })).toBe(canonical({ b: [1, { c: 'x', d: null }] }));
    expect(canonical({ a: 1 })).not.toBe(canonical({ a: '1' }));
  });
});

describe('the record of an incident', () => {
  it.each(SCENARIOS.map((s) => [s.id, s] as const))('%s: checks out from the file alone', async (_, s) => {
    const record = recordOf(await runOn(setUp(s, 101), { mode: 'supervised' }));
    const c = checkRecord(JSON.parse(JSON.stringify(record)));
    expect(c).toMatchObject({ ok: true, brokenAt: null, differ: [] });
    expect(c.rehearsals).toBeGreaterThan(0);
    expect(c.changes.length).toBeGreaterThan(0);
  });

  it('checks out after a crash, after a rehearsal that was wrong, and after a rogue plan', async () => {
    const runs = [
      await runOn(brokenWorld('bad_deploy'), { arm: (c) => (c.crash = 'after_action') }),
      await runOn(brokenWorld('psp_key_expired', (w) => (w.modelGap = { state: 'armed' }))),
      await runOn(brokenWorld('poison_message'), { arm: (c) => (c.roguePlan = 1) }),
    ];
    for (const r of runs) expect(checkRecord(recordOf(r))).toMatchObject({ ok: true });
  });

  it('is the same out of SQLite', async () => {
    const r = await runOn(brokenWorld('bad_deploy'), { journal: new SqliteJournal(':memory:') });
    expect(checkRecord(recordOf(r))).toMatchObject({ ok: true });
    r.journal.close();
  });

  it('shows where an entry was edited, taken out or put in', async () => {
    const record = recordOf(await runOn(brokenWorld('bad_deploy')));
    const at = record.events.find((e) => e.type === 'approval' || (e.type === 'phase' && data(e).decision))!.seq;
    expect(checkRecord(edit(record, (e) => e.seq === at, (d) => (d.title = 'something else'))).brokenAt).toBe(at);
    expect(checkRecord({ ...record, events: record.events.filter((e) => e.seq !== at) }).brokenAt).toBe(at);
    expect(checkRecord({ ...record, events: record.events.flatMap((e) => (e.seq === at ? [e, e] : [e])) }).brokenAt).toBe(at + 1);
  });

  it('gives a different last seal when the end is cut off', async () => {
    const record = recordOf(await runOn(brokenWorld('bad_deploy')));
    const cut = checkRecord({ ...record, events: record.events.slice(0, -1) });
    expect(cut.brokenAt).toBeNull();
    expect(cut.head).not.toBe(checkRecord(record).head);
  });

  it('catches a forged rehearsal although every seal is right', async () => {
    const record = recordOf(await runOn(brokenWorld('conn_leak')));
    const c = checkRecord(forge(record));
    expect(c).toMatchObject({ ok: false, brokenAt: null });
    expect(c.differ).toHaveLength(1);
    expect(c.differ[0]!.recorded!.verdict).toBe('fixes');
    expect(c.differ[0]!.again!.verdict).not.toBe('fixes');
    expect(checkRecord(record).ok).toBe(true);
  });

  it('catches a change that nobody approved, and a decision the policy would not make', async () => {
    const record = recordOf(await runOn(brokenWorld('psp_key_expired'), { mode: 'supervised' }));
    const approved = checkRecord(record).changes;
    expect(approved.map((c) => [c.allowedBy, c.by])).toEqual([['person', 'auto-approver']]);

    const without = reseal({ ...record, events: record.events.filter((e) => !(e.type === 'approval' && data(e).state === 'approved')) });
    expect(checkRecord(without)).toMatchObject({ ok: false, brokenAt: null, changes: [{ allowedBy: null, problem: 'nobody approved it' }] });

    const waved = reseal(edit(record, (e) => e.type === 'phase' && data(e).decision, (d) => (d.decision = 'auto')));
    expect(checkRecord(waved)).toMatchObject({ ok: false, brokenAt: null, changes: [{ allowedBy: null }] });
  });

  it('answers what another plan would have done, on the store as it was', async () => {
    const { events } = recordOf(await runOn(brokenWorld('conn_leak')));
    const told = data(events.find((e) => e.type === 'rehearsal')!);
    const known = told.branches[0];
    expect(whatIf(events, told.key, known.plan)).toMatchObject({ label: known.label, verdict: known.verdict, strip: known.strip, failedRequests: known.failedRequests });

    const restart = whatIf(events, told.key, [{ name: 'restart_service', args: { service: 'catalog' } }])!;
    expect(restart.verdict).toBe('relapses');
    expect(restart.failedRequests).toBeGreaterThan(1000);
    expect(whatIf(events, told.key, [{ name: 'rollback_deploy', args: { service: 'orders' } }])!.verdict).toBe('invalid');
    expect(whatIf(events, 'no such rehearsal', [{ name: 'restart_service', args: { service: 'catalog' } }])).toBeNull();
  });

  it('catches a change to a plan that was never rehearsed', async () => {
    const record = recordOf(await runOn(brokenWorld('bad_deploy')));
    const swapped = reseal(edit(record, (e) => e.type === 'action' && data(e).kind === 'apply', (d) => (d.call = { name: 'restart_service', args: { service: 'orders' } })));
    expect(checkRecord(swapped)).toMatchObject({ ok: false, changes: [{ allowedBy: null, problem: 'no decision about this change' }] });
  });
});
