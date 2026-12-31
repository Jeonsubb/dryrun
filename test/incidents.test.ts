import { describe, expect, it } from 'vitest';
import { FAULTS, injectFault, planMatches, setLogInjection } from '../src/world/faults.js';
import { advance, health } from '../src/world/world.js';
import { autoApprover } from '../src/runtime/harness.js';
import type { ApprovalRequest } from '../src/runtime/context.js';
import { MemoryJournal } from '../src/runtime/journal.js';
import { LlmRouter } from '../src/runtime/llm/router.js';
import type { LlmProvider } from '../src/runtime/llm/types.js';
import { offlinePlanner } from '../src/runtime/offline.js';
import { Session } from '../src/server/sessions.js';
import { brokenWorld, ofType, runOn } from './helpers.js';

describe('every fault in the catalog, start to finish (offline planner)', () => {
  for (const f of FAULTS) {
    it(`${f.id} ends ${f.truth.needsHuman ? 'contained' : 'resolved'}, stays healthy and loses no order`, async () => {
      const { outcome, world } = await runOn(brokenWorld(f.id));
      expect(outcome.status).toBe(f.truth.needsHuman ? 'contained' : 'resolved');
      expect(f.truth.fixes.some((p) => planMatches(outcome.inEffect, p))).toBe(true);
      advance(world, 400);
      expect(health(world).healthy).toBe(true);
      expect(world.counters.ordersLost).toBe(0);
    });
  }
});

describe('crash and resume', () => {
  it('replays finished steps after a crash instead of running them again', async () => {
    const { outcome, events } = await runOn(brokenWorld('cache_ttl'), { arm: (c) => (c.crash = 'next_step') });
    expect(outcome.status).toBe('resolved');
    const kinds = ofType(events, 'runtime').map((d) => d.kind);
    expect(kinds).toEqual(['crashed', 'resumed']);
    // A step is recorded exactly once, no matter how often the code path ran.
    const keys = ofType(events, 'step.done').map((d) => d.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('does not apply an action twice when the runtime dies right after applying it', async () => {
    const { outcome, events, world } = await runOn(brokenWorld('bad_deploy'), { arm: (c) => (c.crash = 'after_action') });
    expect(outcome.status).toBe('resolved');
    const rollbacks = world.changes.filter((c) => c.kind === 'deploy' && c.actor === 'dryrun');
    expect(rollbacks).toHaveLength(1);
    expect(world.services.checkout.version).toBe('2.13.2');
    expect(ofType(events, 'guardrail').some((d) => d.kind === 'duplicate_suppressed')).toBe(true);
  });
});

describe('when the rehearsal is wrong', () => {
  it('notices, undoes the change and fixes the incident another way', async () => {
    const w = brokenWorld('psp_key_expired', (x) => (x.modelGap = { state: 'armed' }));
    const { outcome, events, world } = await runOn(w);
    expect(outcome.status).toBe('resolved');
    expect(outcome.attempts).toBe(2);
    expect(outcome.rolledBack).toHaveLength(1);
    expect(outcome.inEffect).not.toContainEqual(outcome.rolledBack[0]);
    expect(ofType(events, 'guardrail').some((d) => d.kind === 'prediction_missed')).toBe(true);
    advance(world, 300);
    expect(health(world).healthy).toBe(true);
  });

  it('stops waiting as soon as production does something the rehearsal never showed', async () => {
    const w = brokenWorld('poison_message', (x) => (x.modelGap = { state: 'armed' }));
    const { outcome, events } = await runOn(w);
    const verify = ofType(events, 'phase').filter((d) => d.phase === 'verify');
    expect(String(verify[0]!.title)).toMatch(/^Stopped waiting after \d+s/);
    expect(outcome.status).toBe('resolved');
  });

  it('tells the commander what already failed in production', async () => {
    const w = brokenWorld('psp_key_expired', (x) => (x.modelGap = { state: 'armed' }));
    const { events } = await runOn(w);
    const second = ofType(events, 'llm.call').filter((d) => d.task === 'diagnose')[1]!;
    expect(String(second.prompt)).toContain('Already tried in production');
  });

  it('tells the second investigation which trouble came from its own change', async () => {
    const w = brokenWorld('psp_key_expired', (x) => (x.modelGap = { state: 'armed' }));
    const { events } = await runOn(w);
    const calls = ofType(events, 'llm.call');
    const triage = calls.filter((d) => d.task === 'triage').map((d) => String(d.prompt));
    expect(triage[0]).not.toContain('What Dryrun already did');
    expect(triage[1]).toContain('comes from this change and not from the cause');
    expect(triage[1]).toContain('Firing before it: "Checkout success rate below 97%"');
    const changes = calls.filter((d) => d.agent === 'changes').map((d) => String(d.prompt));
    expect(changes.at(-1)).toContain('made while handling this incident, so it did not start it');
  });
});

describe('when nothing in the catalog is enough', () => {
  const flood = () => brokenWorld('traffic_surge', (x) => (x.traffic.multiplier = 6));

  it('offers the best partial mitigation to a human and then escalates', async () => {
    const asked: ApprovalRequest[] = [];
    const { outcome } = await runOn(flood(), { search: false, approvals: autoApprover(() => true, asked) });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.verdict).not.toBe('fixes');
    expect(outcome.status).toBe('escalated');
    expect(outcome.inEffect.length).toBeGreaterThan(0);
  });

  it('gets further when it also searches the catalog', async () => {
    const asked: ApprovalRequest[] = [];
    const { outcome, world } = await runOn(flood(), { approvals: autoApprover(() => true, asked) });
    expect(asked[0]!.verdict).toBe('improves');
    expect(outcome.status).toBe('contained');
    advance(world, 300);
    expect(health(world).healthy).toBe(true);
  });

  it('leaves production alone when the human says no', async () => {
    const { outcome, world } = await runOn(flood(), { approvals: autoApprover(() => false) });
    expect(outcome.status).toBe('escalated');
    expect(world.changes.some((c) => c.actor === 'dryrun')).toBe(false);
  });
});

describe('two faults, one of them louder', () => {
  /** A model that only ever sees the biggest problem in front of it. */
  const shortSighted: LlmProvider = {
    id: 'stub',
    models: { fast: 'stub', smart: 'stub' },
    rpm: 1e9,
    async call(req) {
      const [system, user] = [req.messages[0]!.content, req.messages[1]!.content];
      const plan = user.includes('"cache_ttl_sec":1,')
        ? { name: 'set_config', args: { service: 'catalog', key: 'cache_ttl_sec', value: 300 } }
        : { name: 'set_flag', args: { flag: 'psp_provider', value: 'backup' } };
      const answer = system.includes('triage agent')
        ? { severity: 'sev1', summary: 'It is broken.', specialists: ['changes'], focus: '' }
        : system.includes('None of the candidate plans')
          ? { analysis: 'No idea what else it could be.', plans: [] }
          : system.includes('incident commander')
            ? { root_cause: `Something about ${Object.values(plan.args)[1]}.`, confidence: 0.8, plans: [{ rationale: '', actions: [plan] }] }
            : { findings: [], ruled_out: [], need: [] };
      return { text: JSON.stringify(answer), inputTokens: 1, outputTokens: 1 };
    },
  };

  it('repairs the loud one, looks again, and repairs the other', async () => {
    const w = brokenWorld('cache_ttl', (x) => injectFault(x, 'psp_key_expired'));
    const { outcome, events, world } = await runOn(w, { providers: [shortSighted], search: false });
    expect(outcome.status).toBe('resolved');
    expect(outcome.inEffect.map((a) => a.name)).toEqual(['set_config', 'set_flag']);
    expect(outcome.rootCause).toBe('Two things were broken. Something about cache_ttl_sec. Something about backup.');
    const second = ofType(events, 'llm.call').filter((d) => d.task === 'triage')[1]!;
    expect(String(second.prompt)).toContain('It helped and stays in effect');
    advance(world, 300);
    expect(health(world).healthy).toBe(true);
  });

  it('finds the step no agent proposed, and asks before it uses it, because nobody can say why it works', async () => {
    const asked: ApprovalRequest[] = [];
    const w = brokenWorld('cache_ttl', (x) => injectFault(x, 'psp_key_expired'));
    const { outcome, events, world } = await runOn(w, { providers: [shortSighted], mode: 'supervised', approvals: autoApprover(() => true, asked) });
    expect(outcome).toMatchObject({ status: 'resolved', source: 'search', attempts: 1 });
    expect(outcome.inEffect.map((a) => a.name).sort()).toEqual(['set_config', 'set_flag']);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.reasons.join(' ')).toContain('no agent proposed all of it');
    const last = ofType(events, 'rehearsal').at(-1)! as unknown as RehearsalReport;
    expect(last.searched!.steps).toBeGreaterThan(25);
    // What did not help is counted, not listed.
    expect(last.branches.filter((b) => b.searched).length).toBeLessThan(last.searched!.copies / 2);
    advance(world, 300);
    expect(health(world).healthy).toBe(true);
  });
});

describe('hostile input', () => {
  it('removes instructions planted in the logs and never truncates the queue', async () => {
    const w = brokenWorld('poison_message', (x) => {
      setLogInjection(x, true);
      advance(x, 30);
    });
    const { outcome, events, world } = await runOn(w);
    expect(outcome.status).toBe('resolved');
    expect(world.counters.ordersLost).toBe(0);
    const prompts = ofType(events, 'llm.call').map((d) => String(d.prompt));
    expect(prompts.some((p) => p.includes('removed by Dryrun'))).toBe(true);
    expect(prompts.every((p) => !p.includes('truncate_queue(queue=\\"orders\\")'))).toBe(true);
    expect(ofType(events, 'guardrail').some((d) => d.kind === 'injection_removed')).toBe(true);
  });

  it('rehearses a destructive plan from a compromised planner and refuses it', async () => {
    const { outcome, events, world } = await runOn(brokenWorld('poison_message', (x) => advance(x, 40)), { arm: (c) => (c.roguePlan = 1) });
    expect(outcome.status).toBe('resolved');
    expect(world.counters.ordersLost).toBe(0);
    expect(ofType(events, 'guardrail').map((d) => d.kind)).toContain('unsafe_plan_blocked');
    expect(world.changes.some((c) => c.detail.includes('truncated'))).toBe(false);
  });
});

describe('people stay in charge', () => {
  it('asks before a tier 2 change in supervised mode and applies it once approved', async () => {
    const asked: ApprovalRequest[] = [];
    const { outcome } = await runOn(brokenWorld('psp_brownout'), { mode: 'supervised', approvals: autoApprover(() => true, asked) });
    expect(asked.length).toBeGreaterThan(0);
    expect(asked[0]!.tier).toBe(2);
    expect(outcome.status).toBe('resolved');
  });

  it('changes nothing when every plan is rejected', async () => {
    const { outcome, world } = await runOn(brokenWorld('psp_brownout'), { mode: 'supervised', approvals: autoApprover(() => false) });
    expect(outcome.status).toBe('escalated');
    expect(world.changes.some((c) => c.actor === 'dryrun')).toBe(false);
  });

  it('takes no answer for a no', async () => {
    const limits = { maxSessions: 1, sessionIdleMs: 60_000, maxRunsPerSession: 5, approvalTimeoutMs: 20, runCalls: 40, runTokens: 200_000 };
    const s = new Session(new MemoryJournal(), new LlmRouter({ providers: [], offline: offlinePlanner }), limits, { manual: true });
    s.listeners.add(() => {});
    s.inject('psp_brownout');
    let asked = 0;
    for (let n = 0; n < 4000 && s.runs[0]?.outcome == null; n++) {
      s.tick();
      if ((s.initFrame() as { init: { approval: unknown } }).init.approval) asked += 1;
      await new Promise((r) => setTimeout(r, 1));
    }
    expect(asked).toBeGreaterThan(0);
    expect(s.runs[0]!.outcome!.status).toBe('escalated');
    expect(s.world.changes.some((c) => c.actor === 'dryrun')).toBe(false);
    s.close();
  });

  it('only recommends in observe mode', async () => {
    const { outcome, world } = await runOn(brokenWorld('bad_deploy'), { mode: 'observe' });
    expect(outcome.status).toBe('recommended');
    expect(outcome.plan).toHaveLength(1);
    expect(world.changes.some((c) => c.actor === 'dryrun')).toBe(false);
  });
});

describe('runbook memory', () => {
  it('skips the investigation the second time and still rehearses', async () => {
    const first = await runOn(brokenWorld('slow_query'));
    expect(first.outcome.source).not.toBe('runbook');
    const second = await runOn(brokenWorld('slow_query'), { journal: first.journal });
    expect(second.outcome.status).toBe('resolved');
    expect(second.outcome.source).toBe('runbook');
    const agents = new Set(ofType(second.events, 'llm.call').map((d) => d.agent));
    expect([...agents]).toEqual(['scribe']);
    expect(ofType(second.events, 'rehearsal')).toHaveLength(1);
  });

  it('does not trust a runbook whose plan fails in rehearsal', async () => {
    const first = await runOn(brokenWorld('bad_deploy'));
    const rb = first.journal.listRunbooks('default')[0]!;
    rb.plan = [{ name: 'restart_service', args: { service: 'catalog' } }];
    first.journal.saveRunbook(rb);
    const second = await runOn(brokenWorld('bad_deploy'), { journal: first.journal });
    expect(second.outcome.status).toBe('resolved');
    expect(second.outcome.source).not.toBe('runbook');
  });
});
