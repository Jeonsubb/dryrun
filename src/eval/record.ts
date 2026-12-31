/**
 * Records what a model answers in the five situations under "Start here", so that the
 * demo can play them back without a key (src/runtime/llm/recorded.ts).
 *
 *   LLM_BASE_URL=http://localhost:8812/v1 LLM_MODEL=... npm run record -- --model "Qwen3.5 9B" --machine "a laptop"
 *
 * It plays each situation in a session whose clock it moves itself. While a model call is
 * out the clock stands still, so it does not matter how slow the model is: played back,
 * the run asks the same questions at the same simulated second.
 *
 * A situation is played several times: again with the runbook it left behind, in
 * autonomous mode, and with a person who says no. Prompts that were asked before are
 * answered from the recording, so the repeats cost one or two calls each.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { MemoryJournal } from '../runtime/journal.js';
import { providersFromEnv, resolveProviders } from '../runtime/llm/providers.js';
import { promptKey, type RecordedAnswer, type Recording } from '../runtime/llm/recorded.js';
import { LlmRouter } from '../runtime/llm/router.js';
import type { LlmProvider } from '../runtime/llm/types.js';
import { offlinePlanner } from '../runtime/offline.js';
import type { Mode } from '../runtime/policy.js';
import { SCENARIOS, Session, type Limits } from '../server/sessions.js';

const LIMITS: Limits = { maxSessions: 1, sessionIdleMs: 3600_000, maxRunsPerSession: 100, approvalTimeoutMs: 60_000, runCalls: 40, runTokens: 200_000 };

/** Simulated seconds an answer takes when it is played back: about as long as a fast hosted model needs. */
const playbackSeconds = (outputTokens: number) => Math.min(8, Math.max(2, Math.round(outputTokens / 40)));

/** Wraps a live provider: asks it once per prompt and keeps the answer. */
export class Recorder {
  readonly answers = new Map<string, RecordedAnswer>();
  private out = 0;
  private queue: Promise<unknown> = Promise.resolve();
  asked = 0;

  constructor(
    private readonly live: LlmProvider,
    private readonly onAnswer: (a: RecordedAnswer) => void = () => {},
  ) {}

  /** True while a call to the live model is out. The clock has to stand still for as long. */
  get busy(): boolean {
    return this.out > 0;
  }

  /** `recording` marks it for the session, which then waits for approvals the way the demo does. */
  provider(): LlmProvider {
    return {
      id: 'recorded',
      models: this.live.models,
      rpm: 1e9,
      recording: { model: this.live.models.smart, machine: '', recordedAt: '' },
      call: async (req) => {
        const key = promptKey(req.messages);
        let a = this.answers.get(key);
        if (!a) {
          this.out += 1;
          try {
            // One at a time. A model on a laptop answers in sequence anyway, and the order stays the same.
            const turn = this.queue.then(async () => {
              const started = Date.now();
              const ans = await this.live.call(req);
              return { ...ans, latencyMs: Date.now() - started };
            });
            this.queue = turn.catch(() => {});
            const ans = await turn;
            this.asked += 1;
            a = {
              key,
              agent: /You are the (?:(\w+) (?:agent|specialist)|incident (commander))/.exec(req.messages[0]!.content)?.slice(1).find(Boolean) ?? 'scribe',
              text: ans.text,
              inputTokens: ans.inputTokens,
              outputTokens: ans.outputTokens,
              latencyMs: ans.latencyMs,
              seconds: playbackSeconds(ans.outputTokens),
            };
            this.answers.set(key, a);
            this.onAnswer(a);
          } finally {
            this.out -= 1;
          }
        }
        await req.pass?.(a.seconds);
        return { text: a.text, inputTokens: a.inputTokens, outputTokens: a.outputTokens, latencyMs: a.latencyMs };
      },
    };
  }
}

const settled = () => new Promise<void>((r) => setImmediate(r));

export interface Played {
  scenario: string;
  status: string;
  /** Everything the run wrote down, without wall-clock times and ids that are new every time. */
  trail: string[];
  modelCalls: number;
  offlineCalls: number;
}

/** Plays one situation to its end and returns what happened. `busy` holds the clock. */
export async function play(session: Session, scenario: string, opts: { approve?: boolean; busy?: () => boolean } = {}): Promise<Played> {
  const before = session.runs.length;
  session.playScenario(scenario);
  for (let ticks = 0; ticks < 3000; ticks++) {
    do await settled();
    while (opts.busy?.());
    if (session.pending) {
      session.answer(session.pending.id, opts.approve ?? true, 'the operator');
      continue;
    }
    if (session.runs.length > before && !session.active) break;
    session.tick();
  }
  const run = session.runs[session.runs.length - 1]!;
  const wallClock = new Set(['ms', 'wallMs', 'latencyMs', 'idempotencyKey']);
  const trail = session.trail(run.id).map((e) => `${e.vt} ${e.type} ${JSON.stringify(e.data, (k, v: unknown) => (wallClock.has(k) ? undefined : v))}`);
  return { scenario, status: run.status, trail, modelCalls: run.stats?.modelCalls ?? 0, offlineCalls: run.stats?.offlineCalls ?? 0 };
}

export function newSession(provider: LlmProvider): Session {
  const s = new Session(new MemoryJournal(), new LlmRouter({ providers: [provider], offline: offlinePlanner, timeoutMs: { fast: 3600_000, smart: 3600_000 } }), LIMITS, { manual: true });
  // Nobody watches, but incidents are only picked up when somebody does.
  s.listeners.add(() => {});
  return s;
}

/** The ways in which the demo gets played: supervised three times in a row, autonomous, and with a person who says no. */
export const VARIANTS: { mode: Mode; approve: boolean; times: number }[] = [
  { mode: 'supervised', approve: true, times: 3 },
  { mode: 'autonomous', approve: true, times: 2 },
  { mode: 'supervised', approve: false, times: 1 },
];

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      scenarios: { type: 'string', default: SCENARIOS.map((s) => s.id).join(',') },
      model: { type: 'string' },
      machine: { type: 'string', default: 'a laptop' },
      out: { type: 'string', default: 'recorded/answers.json' },
      fresh: { type: 'boolean', default: false },
    },
  });
  const { ready, notes } = await resolveProviders(providersFromEnv(process.env));
  for (const n of notes) console.log(`[models] ${n}`);
  const live = ready[0];
  if (!live) throw new Error('no model provider is configured, see .env.example');

  const file = path.resolve(values.out);
  mkdirSync(path.dirname(file), { recursive: true });
  const recorder = new Recorder(live, (a) => {
    console.log(`     ${a.agent}: ${a.inputTokens} in, ${a.outputTokens} out, ${(a.latencyMs / 1000).toFixed(1)} s`);
    save();
  });
  if (existsSync(file) && !values.fresh) for (const a of (JSON.parse(readFileSync(file, 'utf8')) as Recording).answers) recorder.answers.set(a.key, a);
  const save = () => {
    const recording: Recording = { model: values.model ?? live.models.smart, machine: values.machine, recordedAt: new Date().toISOString().slice(0, 10), answers: [...recorder.answers.values()] };
    writeFileSync(file, `${JSON.stringify(recording, null, 1)}\n`);
  };

  for (const id of values.scenarios.split(',')) {
    for (const v of VARIANTS) {
      const session = newSession(recorder.provider());
      session.setMode(v.mode);
      for (let n = 1; n <= v.times; n++) {
        const asked = recorder.asked;
        const p = await play(session, id, { approve: v.approve, busy: () => recorder.busy });
        console.log(`${id} ${v.mode}${v.approve ? '' : ', rejecting'} #${n}: ${p.status}, ${recorder.asked - asked} new answers, ${p.offlineCalls} by rules, ${p.trail.length} events`);
      }
      session.close();
    }
  }
  save();
  console.log(`${recorder.answers.size} answers in ${file}`);
}

if (process.argv[1] && /record\.(ts|js)$/.test(process.argv[1])) await main();
