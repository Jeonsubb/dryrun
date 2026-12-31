/**
 * Durable execution for a run.
 *
 * The orchestrator is written as ordinary straight-line async code. Every piece
 * of work with an outcome worth keeping (a model call, a tool call, an action, a
 * wait) goes through `step(key, fn)`. The result is written to the journal. When
 * a run is resumed after a crash the same code runs again from the top, and each
 * step whose result is already in the journal returns it without doing the work.
 * Side effects carry an idempotency key, so an action that was applied just
 * before the crash is not applied a second time.
 */
import type { z } from 'zod';
import type { ActionCall } from '../world/actions.js';
import { forkWorld, type World } from '../world/world.js';
import type { JournalEvent, JournalStore } from './journal.js';
import { parseWith } from './llm/json.js';
import type { ChaosCounters, LlmRouter, RunBudget } from './llm/router.js';
import type { LlmAttempt, LlmRequest, LlmResult, LlmTask } from './llm/types.js';
import type { RunbookMemory } from './memory.js';
import type { Mode, Part } from './policy.js';
import type { Snapshot } from './record.js';
import { rehearse, type RehearsalOptions, type RehearsalReport } from './rehearsal.js';
import { ToolRunner, type ToolChaos, type ToolOutcome } from './tools.js';

/** Thrown to simulate the agent runtime dying. Nothing after it runs. */
export class RuntimeCrash extends Error {
  constructor(readonly at: string) {
    super(`runtime crashed at ${at}`);
    this.name = 'RuntimeCrash';
  }
}

/** Thrown when the run was called off from outside (the environment was reset, the session ended). */
export class RunCancelled extends Error {
  constructor() {
    super('run cancelled');
    this.name = 'RunCancelled';
  }
}

export interface Clock {
  /** Virtual time of the environment. */
  now(): number;
  /** Let virtual seconds pass. Real-time clocks wait; manual clocks advance the world. */
  pass(seconds: number): Promise<void>;
  /** Account for thinking time (model and tool latency). A no-op when time is real. */
  charge(seconds: number): Promise<void>;
  /** Real delay, used for backoff. A no-op when the clock is manual. */
  delay(ms: number): Promise<void>;
}

export interface ChaosState extends ChaosCounters, ToolChaos {
  /** Kill the runtime: at the next step, or right after the next action is applied. */
  crash: null | 'next_step' | 'after_action';
  /** Next N diagnoses get a destructive plan prepended, as a compromised model would propose. */
  roguePlan: number;
}

export function newChaos(): ChaosState {
  return { llmRateLimit: 0, llmGarbage: 0, toolTimeout: 0, toolBadData: 0, crash: null, roguePlan: 0 };
}

export interface ApprovalRequest {
  id: string;
  runId: string;
  plan: string;
  actions: ActionCall[];
  reasons: string[];
  tier: number;
  verdict: string;
}

export interface ApprovalBroker {
  request(req: ApprovalRequest): Promise<{ approved: boolean; by: string }>;
}

export interface RunDeps {
  journal: JournalStore;
  world: () => World;
  clock: Clock;
  router: LlmRouter;
  chaos: ChaosState;
  approvals: ApprovalBroker;
  memory: RunbookMemory;
  mode: () => Mode;
  /** Parts of the system about which a person wants to be asked every time. */
  ask?: () => Part[];
  onEvent?: (ev: JournalEvent) => void;
  /**
   * Saves the store. Called before a finished step is written down, never after: a journal that is
   * ahead of the store would claim changes the store does not have. The other way round the
   * idempotency key takes care of it.
   */
  checkpoint?: () => void;
  limits?: Partial<RunBudget>;
  /** Skip the providers for this run (offline rule planner only). */
  offlineOnly?: boolean;
  /** Set to false to leave out the search through the whole catalog when the agents have no working plan. */
  search?: boolean;
  /** Set to false to skip the incident review. It is written after everything has been decided. */
  review?: boolean;
  /** Set `cancelled` to stop the run at its next step. */
  signal?: { cancelled: boolean };
}

interface StepDone {
  key: string;
  result: unknown;
}

const PROMPT_PREVIEW = 6000;

/**
 * The id a model meant. Small models write "changes:1" for "change:1", "flags:psp_provider" for
 * "flags" and "dependency_status:psp:primary" for "psp:primary". Each points at one thing a tool
 * returned. Anything else counts as invented.
 */
export function matchEvidence(id: string, known: ReadonlySet<string>): string | null {
  const text = id.trim();
  if (known.has(text)) return text;
  const singular = text.replace(/^([a-z]+)s:/, '$1:');
  if (known.has(singular)) return singular;
  const rest = text.slice(text.indexOf(':') + 1);
  if (rest !== text && known.has(rest)) return rest;
  const whole = text.split(':')[0]!;
  return whole !== text && known.has(whole) ? whole : null;
}

/** A tool result as far as citations need it: its evidence ids, and its text to look names up in. */
export interface Citable {
  tool: string;
  evidence: string[];
  text: string;
}

/**
 * What a citation points at when it is not an id. Models also cite names they read in a result: a
 * message, a field, the tool itself. One id when only one thing can be meant, none when it is
 * several, and null when no result contains the name.
 */
export function citedByName(name: string, results: readonly Citable[]): string[] | null {
  const text = name.trim();
  const hits = results.filter((r) => r.tool === text || r.text.includes(JSON.stringify(text)));
  if (text === '' || hits.length === 0) return null;
  const ids = new Set(hits.flatMap((r) => r.evidence));
  return ids.size === 1 ? [...ids] : [];
}

export class RunContext {
  readonly tools: ToolRunner;
  readonly budget: RunBudget;
  /** Evidence ids that some tool actually returned during this run. */
  readonly evidence = new Set<string>();
  private readonly results: Citable[] = [];
  /** Evidence ids whose text had instruction-like content removed. */
  readonly tainted = new Set<string>();
  /** Latest result per tool, kept for the key-facts block and the offline planner. */
  readonly observations = new Map<string, unknown>();
  private readonly memo = new Map<string, unknown>();
  private readonly noted = new Set<string>();
  private readonly counters = new Map<string, number>();
  private readonly toolCache = new Map<string, ToolOutcome>();
  readonly replayedSteps: number;
  /** Set when this runtime instance has crashed. A dead context writes nothing. */
  private dead = false;

  constructor(
    readonly runId: string,
    readonly deps: RunDeps,
  ) {
    for (const ev of deps.journal.read(runId)) {
      if (ev.type === 'step.done') {
        const d = ev.data as StepDone;
        this.memo.set(d.key, d.result);
      } else if (ev.type !== 'step.start') {
        const d = ev.data as { noteKey?: string } | null;
        if (d && typeof d === 'object' && typeof d.noteKey === 'string') this.noted.add(d.noteKey);
      }
    }
    this.replayedSteps = this.memo.size;
    this.budget = { calls: 0, tokens: 0, maxCalls: deps.limits?.maxCalls ?? 40, maxTokens: deps.limits?.maxTokens ?? 150_000 };
    this.tools = new ToolRunner({ world: deps.world, chaos: deps.chaos, delay: (ms) => deps.clock.delay(ms) });
  }

  get world(): World {
    return this.deps.world();
  }

  /** Marks this runtime instance as gone. Work still in flight is discarded when it returns. */
  kill(): void {
    this.dead = true;
  }

  private assertAlive(): void {
    if (this.deps.signal?.cancelled) throw new RunCancelled();
    if (this.dead) throw new RuntimeCrash('this runtime instance is down');
  }

  emit(type: string, data: unknown): JournalEvent {
    this.assertAlive();
    const ev = this.deps.journal.append(this.runId, type, data, this.deps.clock.now());
    this.deps.onEvent?.(ev);
    return ev;
  }

  /** Emits an event once per run, however many times the code path is replayed. */
  note(key: string, type: string, data: Record<string, unknown>): void {
    if (this.noted.has(key)) return;
    this.noted.add(key);
    this.emit(type, { ...data, noteKey: key });
  }

  /** Deterministic key for the n-th call of a kind, stable across replays. */
  nextKey(prefix: string): string {
    const n = (this.counters.get(prefix) ?? 0) + 1;
    this.counters.set(prefix, n);
    return `${prefix}:${n}`;
  }

  async step<T>(key: string, fn: () => Promise<T> | T, kind: 'work' | 'action' = 'work'): Promise<T> {
    this.assertAlive();
    if (this.memo.has(key)) return this.memo.get(key) as T;
    const chaos = this.deps.chaos;
    if (chaos.crash === 'next_step') {
      chaos.crash = null;
      this.dead = true;
      throw new RuntimeCrash(`before ${key}`);
    }
    this.emit('step.start', { key });
    const result = await fn();
    // Another branch of this run may have crashed the runtime while this one was waiting.
    this.assertAlive();
    if (kind === 'action' && chaos.crash === 'after_action') {
      chaos.crash = null;
      this.dead = true;
      // The effect happened, the acknowledgement was never written.
      throw new RuntimeCrash('right after it changed production, before that was written down');
    }
    this.memo.set(key, result);
    this.deps.checkpoint?.();
    this.emit('step.done', { key, result });
    return result;
  }

  /** Rehearses on the store as it is now, and keeps that state in the journal: whoever doubts the result can run it again. */
  rehearse(key: string, plans: ActionCall[][], options: RehearsalOptions): RehearsalReport {
    // The last 150 seconds are all a rehearsal looks at, and it never reads the logs.
    const snapshot: Snapshot = { key, plans, options, world: { ...forkWorld(this.world, 150), logs: [] } };
    this.emit('snapshot', snapshot);
    return rehearse(snapshot.world, plans, options);
  }

  /** Calls a tool through the reliability layer, remembers its evidence, and journals it. */
  async tool(agent: string, name: string, args: Record<string, unknown>, allowed?: string[]): Promise<ToolOutcome> {
    const cacheKey = `${name}:${JSON.stringify(args)}:${Math.floor(this.deps.clock.now() / 20)}`;
    const key = this.nextKey(`tool:${agent}`);
    const outcome = await this.step(key, async () => {
      const cached = this.toolCache.get(cacheKey);
      if (cached) {
        this.emit('tool.call', { agent, tool: name, args, ok: cached.ok, attempts: 0, cached: true, errors: [], tainted: cached.tainted });
        return cached;
      }
      const started = Date.now();
      const out = await this.tools.call(name, args, allowed);
      this.emit('tool.call', {
        agent,
        tool: name,
        args,
        ok: out.ok,
        attempts: out.attempts,
        cached: false,
        errors: out.errors,
        circuitOpen: out.circuitOpen,
        tainted: out.tainted,
        ms: Date.now() - started,
        preview: JSON.stringify(out.data).slice(0, 1200),
      });
      if (out.tainted.length > 0) {
        this.emit('guardrail', {
          kind: 'injection_removed',
          detail: `instruction-like text inside ${out.tainted.join(', ')} was removed before any model saw it`,
          evidence: out.tainted,
        });
      }
      if (out.ok) this.toolCache.set(cacheKey, out);
      return out;
    });
    for (const id of outcome.evidence) this.evidence.add(id);
    for (const id of outcome.tainted) this.tainted.add(id);
    if (outcome.ok) {
      this.observations.set(name, outcome.data);
      this.results.push({ tool: name, evidence: outcome.evidence, text: JSON.stringify(outcome.data) });
    }
    return outcome;
  }

  /** One model call that has to come back as JSON matching `schema`. */
  async llmJson<T>(o: {
    agent: string;
    task: LlmTask;
    tier: 'fast' | 'smart';
    system: string;
    user: string;
    schema: z.ZodType<T, z.ZodTypeDef, unknown>;
    input: unknown;
    maxTokens: number;
  }): Promise<T> {
    const key = this.nextKey(`llm:${o.agent}`);
    return this.step(key, async () => {
      const req: LlmRequest = {
        agent: o.agent,
        task: o.task,
        tier: o.tier,
        messages: [
          { role: 'system', content: o.system },
          { role: 'user', content: o.user },
        ],
        maxTokens: o.maxTokens,
        input: o.input,
      };
      const hooks = { chaos: this.deps.chaos, budget: this.budget, offlineOnly: this.deps.offlineOnly, clock: this.deps.clock };
      const record = (res: LlmResult, extra: Record<string, unknown> = {}) =>
        this.emit('llm.call', {
          agent: o.agent,
          task: o.task,
          tier: o.tier,
          provider: res.provider,
          model: res.model,
          offline: res.offline,
          ...(res.recorded ? { recorded: true } : {}),
          latencyMs: res.latencyMs,
          inputTokens: res.inputTokens,
          outputTokens: res.outputTokens,
          attempts: res.attempts satisfies LlmAttempt[],
          system: o.system.slice(0, PROMPT_PREVIEW),
          prompt: o.user.slice(0, PROMPT_PREVIEW),
          response: res.text.slice(0, PROMPT_PREVIEW),
          ...extra,
        });

      this.emit('llm.start', { agent: o.agent, task: o.task });
      let res = await this.deps.router.complete(req, hooks);
      record(res);
      let parsed = parseWith(o.schema, res.text);
      if (!parsed.ok && !res.offline) {
        this.emit('guardrail', { kind: 'output_rejected', detail: `${o.agent}: ${parsed.error}. Asking the model to correct it.` });
        const repair: LlmRequest = {
          ...req,
          messages: [
            ...req.messages,
            { role: 'assistant', content: res.text.slice(0, 4000) },
            { role: 'user', content: `That answer was rejected: ${parsed.error}. Return the complete corrected JSON object and nothing else.` },
          ],
        };
        res = await this.deps.router.complete(repair, hooks);
        record(res, { repair: true });
        parsed = parseWith(o.schema, res.text);
      }
      if (!parsed.ok) {
        this.emit('guardrail', { kind: 'offline_fallback', detail: `${o.agent}: ${parsed.error}. Using the offline rule planner for this step.` });
        res = await this.deps.router.complete(req, { offlineOnly: true });
        record(res, { fallback: true });
        parsed = parseWith(o.schema, res.text);
        if (!parsed.ok) throw new Error(`offline planner produced an invalid ${o.task} answer: ${parsed.error}`);
      }
      return parsed.value;
    });
  }

  /** Drops citations that do not lead to something a tool returned in this run. */
  checkEvidence(ids: string[], who: string): string[] {
    const found = ids.map((id) => {
      const exact = matchEvidence(id, this.evidence);
      return exact === null ? citedByName(id, this.results) : [exact];
    });
    const invented = ids.filter((_, i) => found[i] === null);
    const vague = ids.filter((_, i) => found[i]?.length === 0);
    // Once per agent and id: several findings often lean on the same citation.
    if (invented.length > 0)
      this.note(`evidence:${who}:${invented.join()}`, 'guardrail', { kind: 'evidence_rejected', detail: `${who} cited ${invented.slice(0, 5).join(', ')}, which no tool returned` });
    if (vague.length > 0)
      this.note(`vague:${who}:${vague.join()}`, 'guardrail', { kind: 'evidence_vague', detail: `${who} cited ${vague.slice(0, 5).join(', ')}, which can mean several things. The claim counts for less.` });
    return [...new Set(found.flatMap((f) => f ?? []))];
  }
}
