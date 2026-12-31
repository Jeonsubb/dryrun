import { describe, expect, it } from 'vitest';
import { MemoryJournal } from '../src/runtime/journal.js';
import { promptKey, recordedProvider } from '../src/runtime/llm/recorded.js';
import { LlmRouter, type CallHooks } from '../src/runtime/llm/router.js';
import type { LlmProvider, LlmRequest } from '../src/runtime/llm/types.js';
import { offlinePlanner } from '../src/runtime/offline.js';
import { newSession, play, Recorder } from '../src/eval/record.js';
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
