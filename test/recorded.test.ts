import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MemoryJournal } from '../src/runtime/journal.js';
import { promptKey, recordedProvider, type Recording } from '../src/runtime/llm/recorded.js';
import { LlmRouter, type CallHooks } from '../src/runtime/llm/router.js';
import type { LlmProvider, LlmRequest } from '../src/runtime/llm/types.js';
import { offlinePlanner } from '../src/runtime/offline.js';
import { newSession, play, Recorder, VARIANTS } from '../src/eval/record.js';
import { SCENARIOS, Session } from '../src/server/sessions.js';

/** A stand-in for a live model: slow by a different amount every time, and it answers like the rule planner. */
function slowModel() {
  const asked = new Map<string, LlmRequest>();
  const provider: LlmProvider = {
    id: 'slow',
    models: { fast: 'slow', smart: 'slow' },
    rpm: 1e9,
    async call(req) {
      await new Promise((r) => setTimeout(r, Math.random() * 8));
      const text = offlinePlanner(asked.get(promptKey(req.messages))!);
      return { text, inputTokens: 100, outputTokens: text.length / 4 };
    },
  };
  class Router extends LlmRouter {
    override complete(req: LlmRequest, hooks?: CallHooks) {
      asked.set(promptKey(req.messages), req);
      return super.complete(req, hooks);
    }
  }
  return { provider, Router };
}

const LIMITS = { maxSessions: 1, sessionIdleMs: 60_000, maxRunsPerSession: 25, approvalTimeoutMs: 60_000, runCalls: 40, runTokens: 200_000 };

describe('recorded answers', () => {
  it.each(SCENARIOS.map((s) => s.id))('%s: a recording made with a slow model plays back to the second', async (id) => {
    const { provider, Router } = slowModel();
    const recorder = new Recorder(provider);
    const live = new Session(new MemoryJournal(), new Router({ providers: [recorder.provider()], offline: offlinePlanner }), LIMITS, { manual: true });
    live.listeners.add(() => {});
    const first = await play(live, id, { busy: () => recorder.busy });
    const again = await play(live, id, { busy: () => recorder.busy });
    expect(first.offlineCalls).toBe(0);
    expect(recorder.asked).toBeGreaterThan(4);

    const recording = { model: 'slow', machine: 'a test', recordedAt: '2026-12-31', answers: [...recorder.answers.values()] };
    const demo = newSession(recordedProvider(recording));
    expect((await play(demo, id)).trail).toEqual(first.trail);
    // The second time a runbook is there, and the run is a different one.
    expect((await play(demo, id)).trail).toEqual(again.trail);
    expect(again.trail).not.toEqual(first.trail);
    live.close();
    demo.close();
  });
});

/**
 * The public demo plays recorded/answers.json. Whoever changes a prompt, a tool or the simulator
 * changes the questions, and this test says so. Then the situations have to be recorded again
 * (npm run record).
 */
describe('the recording behind the demo', () => {
  const recording = JSON.parse(readFileSync(new URL('../recorded/answers.json', import.meta.url), 'utf8')) as Recording;
  const ways = SCENARIOS.flatMap((s) => VARIANTS.map((v) => ({ id: s.id, ...v })));
  /**
   * In this incident one specialist talks until its answer is cut off, twice in a row. That is what
   * the model did, so the rule planner answers this step. With a runbook nobody asks that specialist.
   */
  const byRules = (id: string, n: number) => (id === 'idea' && n === 0 ? 1 : 0);

  it.each(ways)('$id, $mode, approvals $approve: every question has its answer', async ({ id, mode, approve, times }) => {
    const demo = newSession(recordedProvider(recording));
    demo.setMode(mode);
    for (let n = 0; n < times; n++) {
      const p = await play(demo, id, { approve });
      expect(p.offlineCalls).toBe(byRules(id, n));
      if (approve) expect(p.status).toBe('resolved');
    }
    demo.close();
  });

  // The console leads a visitor through the situations in this order, in one session.
  it('the tour: the first outage twice, then the others', async () => {
    const demo = newSession(recordedProvider(recording));
    const calls: number[] = [];
    for (const id of ['mask', 'mask', 'wrong', 'crash', 'hostile', 'double', 'idea']) {
      const p = await play(demo, id, { approve: true });
      expect([id, p.status, p.offlineCalls]).toEqual([id, 'resolved', byRules(id, 0)]);
      calls.push(p.modelCalls);
    }
    // The second time there is a runbook. Nobody investigates, only the review is written.
    expect(calls.slice(0, 2)).toEqual([9, 1]);
    demo.close();
  });
});
