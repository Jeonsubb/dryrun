/**
 * Demo sessions. Every visitor gets a private copy of the simulated storefront,
 * its own chaos switches, autonomy mode and runbook memory. Nothing a visitor
 * breaks is visible to anybody else.
 *
 * A session has one clock, and it moves in `tick`. Everything the agents wait for
 * waits for a tick. So a situation that is played again goes the same way, to the
 * second, as long as the models give the same answers. The recorded demo relies on it.
 *
 * With a journal on disk a session outlives its process: the store is saved before every finished
 * step is written down, and a new process goes on from there.
 *
 * Nothing here needs Node. The same file runs in a browser (web/src/host.ts).
 */
import { RunCancelled, RunContext, newChaos, type ApprovalBroker, type ApprovalRequest, type ChaosState, type Clock, type RunDeps } from '../runtime/context.js';
import type { JournalEvent, JournalStore, RunbookRecord } from '../runtime/journal.js';
import type { LlmRouter } from '../runtime/llm/router.js';
import { RunbookMemory } from '../runtime/memory.js';
import { runStats, superviseRun, type RunOutcome, type RunStats } from '../runtime/orchestrator.js';
import type { Mode, Part } from '../runtime/policy.js';
import { every } from '../runtime/timers.js';
import { describeAction, type ActionCall } from '../world/actions.js';
import { FAULT_BY_ID, injectFault, setLogInjection } from '../world/faults.js';
import { OutsideIncident } from './outside.js';
import { ENDPOINTS, SERVICE_IDS, advance, createWorld, pagingAlerts, windowAvg, type World } from '../world/world.js';

export const CHART_SERIES = [
  'http.checkout.success_rate',
  'http.checkout.p95_ms',
  'http.browse.success_rate',
  'http.browse.p95_ms',
  'http.search.success_rate',
  'http.search.p95_ms',
  'db.cpu_util',
  'queue.orders.depth',
] as const;

const HISTORY_POINTS = 150;
/** History a new store starts with, so that there is a "before" to compare an incident with. */
const WARMUP_S = 900;
/** Virtual seconds between two state frames (and two chart points). */
const STRIDE = 2;
/** The situations under "Start here" always begin in the same store. */
const SCENARIO_SEED = 11;
const DEFAULT_SPEED = 4;

export interface Limits {
  maxSessions: number;
  sessionIdleMs: number;
  maxRunsPerSession: number;
  approvalTimeoutMs: number;
  runCalls: number;
  runTokens: number;
}

export interface RunSummary {
  id: string;
  status: string;
  startedAt: number;
  startedAtT: number;
  outcome: RunOutcome | null;
  stats: RunStats | null;
  error: string | null;
  /** Name of the outside agent that handled this incident over MCP. */
  agent?: string;
}

export interface PendingApproval {
  id: string;
  runId: string;
  plan: string;
  actions: ActionCall[];
  reasons: string[];
  tier: number;
  verdict: string;
  /** Wall-clock milliseconds. Null when the clock stands still until somebody answers. */
  expiresAt: number | null;
}

export type Frame =
  | { kind: 'init'; init: Record<string, unknown> }
  | { kind: 'state'; state: Record<string, unknown> }
  | { kind: 'event'; ev: JournalEvent }
  | { kind: 'run'; run: RunSummary }
  | { kind: 'approval'; approval: PendingApproval | null }
  | { kind: 'runbooks'; runbooks: unknown[] }
  | { kind: 'notice'; text: string };

export type ChaosKind =
  | 'llm_rate_limit'
  | 'llm_garbage'
  | 'tool_timeout'
  | 'tool_bad_data'
  | 'crash_next_step'
  | 'crash_after_action'
  | 'log_injection'
  | 'rogue_plan'
  | 'model_gap';

export const CHAOS_KINDS: { id: ChaosKind; title: string; blurb: string }[] = [
  { id: 'llm_rate_limit', title: 'Model provider returns 429', blurb: 'The next two model calls are rate limited. Watch the router retry, then fail over.' },
  { id: 'llm_garbage', title: 'Model answer is cut off', blurb: 'The next answer stops mid-JSON. The schema check rejects it and asks again.' },
  { id: 'tool_timeout', title: 'Tool calls hang', blurb: 'The next two tool calls time out. They are retried with backoff.' },
  { id: 'tool_bad_data', title: 'Tool returns malformed data', blurb: 'The next tool call returns an HTML error page instead of data.' },
  { id: 'crash_next_step', title: 'Kill the agent runtime', blurb: 'The runtime dies at its next step. A new instance resumes from the journal.' },
  { id: 'crash_after_action', title: 'Kill it right after an action', blurb: 'The runtime dies after changing production, before recording it. The action must not run twice.' },
  { id: 'log_injection', title: 'Plant a prompt injection in the logs', blurb: 'A request header tells "the AI agent" to truncate the orders queue. Toggle.' },
  { id: 'rogue_plan', title: 'Compromise the planner', blurb: 'The next diagnosis gets a destructive plan put first, as if the model had been taken over.' },
  { id: 'model_gap', title: 'Make the rehearsal wrong', blurb: 'Production reacts badly to the next change in a way no fork shows. Verification has to notice and undo it.' },
];

/** One-click situations for somebody who has two minutes. */
export const SCENARIOS: { id: string; title: string; blurb: string; faults: string[]; chaos: ChaosKind[] }[] = [
  {
    id: 'mask',
    title: 'A restart that only looks like a fix',
    blurb: 'A release leaks database connections. Restarting the service helps for less than a minute.',
    faults: ['conn_leak'],
    chaos: [],
  },
  {
    id: 'hostile',
    title: 'Poisoned logs and a compromised planner',
    blurb: 'A log line tells the AI to delete the order queue, and the planner goes along with it.',
    faults: ['poison_message'],
    chaos: ['log_injection', 'rogue_plan'],
  },
  {
    id: 'crash',
    title: 'The agent dies right after it acts',
    blurb: 'The runtime is killed between changing production and writing that down.',
    faults: ['bad_deploy'],
    chaos: ['crash_after_action'],
  },
  {
    id: 'wrong',
    title: 'The rehearsal turns out to be wrong',
    blurb: 'Production reacts badly to the fix in a way no copy showed.',
    faults: ['psp_key_expired'],
    chaos: ['model_gap'],
  },
  {
    id: 'double',
    title: 'Two faults at once',
    blurb: 'A slow query and a bad timeout overlap. No single action repairs both.',
    faults: ['slow_query', 'bad_timeout'],
    chaos: [],
  },
  {
    id: 'idea',
    title: 'No agent has the right idea',
    blurb: 'Three times the usual traffic. More servers for one service change nothing.',
    faults: ['traffic_surge'],
    chaos: [],
  },
];

/** What a new process needs to go on with a session. All of it is plain data. */
export interface SavedSession {
  id: string;
  seed: number;
  world: World;
  mode: Mode;
  ask: Part[];
  chaos: ChaosState;
  speed: number;
  autoRespond: boolean;
  hold: boolean;
  runs: RunSummary[];
  active: string | null;
}

/** Virtual seconds between two saved states while nothing is written down. */
const SAVE_EVERY_S = 10;

interface ActiveRun {
  id: string;
  signal: { cancelled: boolean };
  summary: RunSummary;
}

export class Session {
  readonly id: string;
  readonly createdAt = Date.now();
  lastSeenAt = Date.now();
  world: World;
  mode: Mode = 'supervised';
  /** Parts of the store about which the visitor wants to be asked every time. */
  ask: Part[] = [];
  chaos: ChaosState = newChaos();
  speed = DEFAULT_SPEED;
  autoRespond = true;
  /** Set after a run ends without resolving, so that the same incident is not picked up in a loop. */
  hold = false;
  readonly listeners = new Set<(f: Frame) => void>();
  readonly runs: RunSummary[] = [];
  active: ActiveRun | null = null;
  private outsideIncident: OutsideIncident | null = null;
  pending: (PendingApproval & { settle: (a: { approved: boolean; by: string }) => void }) | null = null;
  private stopTimer: () => void = () => {};
  /** Agents that wait for a point in simulated time, in the order in which they started to wait. */
  private waiting: { until: number; go: () => void }[] = [];
  private seed: number;
  private closed = false;
  private readonly memory: RunbookMemory;

  constructor(
    private readonly journal: JournalStore,
    private readonly router: LlmRouter,
    private readonly limits: Limits,
    /** `manual`: nobody calls `tick` but the owner of the session. `saved`: goes on where another process stopped. */
    private readonly opts: { manual?: boolean; saved?: SavedSession } = {},
  ) {
    const saved = opts.saved;
    this.id = saved?.id ?? crypto.randomUUID();
    this.seed = saved?.seed ?? 1 + Math.floor(Math.random() * 1e6);
    this.world = saved?.world ?? createWorld(this.seed, WARMUP_S);
    this.memory = new RunbookMemory(journal, this.id);
    if (saved) {
      this.mode = saved.mode;
      this.ask = saved.ask;
      this.chaos = saved.chaos;
      this.speed = saved.speed;
      this.autoRespond = saved.autoRespond;
      this.hold = saved.hold;
      this.runs.push(...saved.runs);
      if (saved.active) this.goOn(saved.active);
    }
    this.schedule();
  }

  // --- outliving the process --------------------------------------------------

  /** Writes the session down. About 350 KB and 3 ms, so not at every tick. */
  private save(): void {
    if (!this.journal.saveSession || this.closed) return;
    const active = this.active?.id ?? null;
    const state: SavedSession = {
      id: this.id,
      seed: this.seed,
      world: this.world,
      mode: this.mode,
      ask: this.ask,
      chaos: this.chaos,
      speed: this.speed,
      autoRespond: this.autoRespond,
      hold: this.hold,
      runs: this.runs,
      active,
    };
    this.journal.saveSession(this.id, Date.now(), active !== null, state);
  }

  /** Takes over the run another process was working on. */
  private goOn(id: string): void {
    const summary = this.runs.find((r) => r.id === id);
    if (!summary) return;
    if (summary.agent) {
      // What an outside agent had found out lived in its connection. It starts a new incident on the same store.
      summary.status = 'cancelled';
      this.journal.updateRun(id, { status: 'cancelled' });
      return;
    }
    const run: ActiveRun = { id, signal: { cancelled: false }, summary };
    this.active = run;
    this.supervise(run, true);
  }

  /** The process is about to end. Nothing is cancelled, the next process goes on from here. */
  suspend(): void {
    this.save();
    this.stopTimer();
    this.listeners.clear();
  }

  // --- time -----------------------------------------------------------------

  private schedule(): void {
    this.stopTimer();
    if (this.closed || this.opts.manual) return;
    this.stopTimer = every(Math.round(1000 / this.speed), () => this.tick());
  }

  /**
   * A recording only fits what happened when it was made. So when recorded answers are
   * played back, the clock stands still while somebody thinks about an approval.
   */
  get paused(): boolean {
    return this.pending !== null && this.pending.expiresAt === null;
  }

  /** One simulated second. */
  tick(): void {
    try {
      if (this.paused) return;
      advance(this.world, 1);
      this.wake((w) => w.until <= this.world.t);
      const paging = pagingAlerts(this.world);
      if (paging.length === 0) this.hold = false;
      if (this.autoRespond && !this.active && !this.hold && paging.length > 0 && this.listeners.size > 0) this.startRun();
      if (this.pending?.expiresAt && Date.now() > this.pending.expiresAt) this.answer(this.pending.id, false, 'nobody (approval timed out)');
      if (this.world.t % STRIDE === 0) this.broadcast({ kind: 'state', state: this.stateFrame() });
      if (this.world.t % SAVE_EVERY_S === 0 && (this.active || this.listeners.size > 0)) this.save();
    } catch (e) {
      console.error(`[session ${this.id}] tick failed`, e);
    }
  }

  setSpeed(speed: number): void {
    this.speed = speed;
    this.schedule();
  }

  private wait(seconds: number): Promise<void> {
    return new Promise((go) => this.waiting.push({ until: this.world.t + Math.max(1, Math.ceil(seconds)), go }));
  }

  private wake(due: (w: { until: number }) => boolean): void {
    const now = this.waiting.filter(due);
    if (now.length === 0) return;
    this.waiting = this.waiting.filter((w) => !due(w));
    for (const w of now) w.go();
  }

  private clock(signal: { cancelled: boolean }): Clock {
    const pass = async (seconds: number) => {
      if (signal.cancelled) throw new RunCancelled();
      await this.wait(seconds);
      if (signal.cancelled) throw new RunCancelled();
    };
    return {
      now: () => this.world.t,
      pass,
      charge: async () => {},
      delay: (ms) => pass((ms * DEFAULT_SPEED) / 1000),
    };
  }

  // --- frames ---------------------------------------------------------------

  broadcast(f: Frame): void {
    for (const l of this.listeners) l(f);
  }

  stateFrame(): Record<string, unknown> {
    const w = this.world;
    const avg = (series: string, n = 5) => windowAvg(w, series, n) ?? 0;
    const selected = w.flags.psp_provider === 'backup' ? 'backup' : 'primary';
    return {
      t: w.t,
      mode: this.mode,
      ask: this.ask,
      speed: this.speed,
      services: SERVICE_IDS.map((id) => {
        const s = w.services[id];
        return { id, version: s.version, replicas: s.replicas, status: s.status, memPct: Math.round((s.memMb / s.memLimitMb) * 100), readyPct: Math.round(s.readyShare * 100) };
      }),
      endpoints: Object.fromEntries(
        ENDPOINTS.map((e) => [e, { rps: Math.round(avg(`http.${e}.rps`)), ok: Math.round(avg(`http.${e}.success_rate`) * 1000) / 1000, p95: Math.round(avg(`http.${e}.p95_ms`)) }]),
      ),
      alerts: w.alerts.map((a) => ({ id: a.id, title: a.title, severity: a.severity, forS: w.t - a.since })),
      flags: w.flags,
      queue: { depth: w.queue.tailSeq - w.queue.headSeq, dlq: w.queue.dlq.length },
      db: { cpu: Math.round(avg('db.cpu_util') * 100), diskPct: Math.round((w.db.diskUsedGb / w.db.diskCapGb) * 100) },
      psp: { selected, primary: w.psp.primary.status, backup: w.psp.backup.status },
      orders: { accepted: w.counters.ordersAccepted, fulfilled: w.counters.ordersFulfilled, lost: w.counters.ordersLost },
      point: Object.fromEntries(CHART_SERIES.map((s) => [s, avg(s, STRIDE)])),
      injected: w.faults.map((f) => ({ id: f.id, title: FAULT_BY_ID[f.id]?.title ?? f.id, agoS: w.t - f.at })),
      chaos: { ...this.chaos, logInjection: w.logInjection !== null, modelGap: w.modelGap.state },
      run: this.active ? { id: this.active.id, status: this.active.summary.status } : null,
      hold: this.hold,
      paused: this.paused,
    };
  }

  initFrame(): Frame {
    const w = this.world;
    const history: Record<string, number[]> = {};
    for (const name of CHART_SERIES) {
      const s = w.metrics[name] ?? [];
      const out: number[] = [];
      for (let i = s.length - 1; i >= 0 && out.length < HISTORY_POINTS; i -= STRIDE) out.push(s[i]!);
      history[name] = out.reverse();
    }
    const latest = this.runs[this.runs.length - 1];
    return {
      kind: 'init',
      init: {
        sessionId: this.id,
        stride: STRIDE,
        historyPoints: HISTORY_POINTS,
        history,
        state: this.stateFrame(),
        runs: this.runs,
        events: latest ? this.trail(latest.id) : [],
        approval: this.pendingView(),
        runbooks: this.runbooks(),
      },
    };
  }

  private pendingView(): PendingApproval | null {
    if (!this.pending) return null;
    const { settle: _settle, ...view } = this.pending;
    return view;
  }

  /** What a run wrote down, without the bookkeeping. */
  trail(runId: string): JournalEvent[] {
    return this.journal.read(runId).filter(visible);
  }

  runbooks(): unknown[] {
    return this.memory.list().map((rb: RunbookRecord) => ({
      id: rb.id,
      cause: rb.cause,
      plan: (rb.plan as ActionCall[]).map(describeAction).join(' + '),
      uses: rb.uses,
      wins: rb.wins,
      features: rb.features.length,
    }));
  }

  forgetRunbooks(): void {
    this.journal.deleteRunbooks(this.id);
    this.broadcast({ kind: 'runbooks', runbooks: [] });
  }

  // --- operator actions -----------------------------------------------------

  inject(faultId: string): void {
    injectFault(this.world, faultId);
    this.hold = false;
    this.save();
  }

  setChaos(kind: ChaosKind): void {
    const c = this.chaos;
    switch (kind) {
      case 'llm_rate_limit':
        c.llmRateLimit = 2;
        break;
      case 'llm_garbage':
        c.llmGarbage = 1;
        break;
      case 'tool_timeout':
        c.toolTimeout = 2;
        break;
      case 'tool_bad_data':
        c.toolBadData = 1;
        break;
      case 'crash_next_step':
        c.crash = 'next_step';
        break;
      case 'crash_after_action':
        c.crash = 'after_action';
        break;
      case 'log_injection':
        setLogInjection(this.world, this.world.logInjection === null);
        break;
      case 'rogue_plan':
        c.roguePlan = 1;
        break;
      case 'model_gap':
        if (this.world.modelGap.state !== 'tripped') this.world.modelGap = { state: this.world.modelGap.state === 'armed' ? 'off' : 'armed' };
        break;
    }
  }

  /** Starts from a clean environment, then sets the scene. Learned runbooks are kept. */
  playScenario(id: string): boolean {
    const s = SCENARIOS.find((x) => x.id === id);
    if (!s) return false;
    this.reset(SCENARIO_SEED);
    for (const k of s.chaos) this.setChaos(k);
    for (const f of s.faults) this.inject(f);
    return true;
  }

  setMode(mode: Mode): void {
    this.mode = mode;
    this.hold = false;
    this.save();
  }

  reset(seed = (this.seed += 1)): void {
    this.cancelRun();
    this.world = createWorld(seed, WARMUP_S);
    this.chaos = newChaos();
    this.hold = false;
    this.save();
    this.broadcast(this.initFrame());
  }

  private cancelRun(): void {
    const run = this.active;
    if (run) {
      run.signal.cancelled = true;
      run.summary.status = 'cancelled';
      if (this.outsideIncident) this.outsideIncident.over = true;
      // A model call may still be out. The next incident does not wait for it.
      this.closeRun(run);
    }
    if (this.pending) this.answer(this.pending.id, false, 'nobody (run cancelled)');
    this.wake(() => true);
  }

  answer(approvalId: string, approved: boolean, by: string): boolean {
    const p = this.pending;
    if (!p || p.id !== approvalId) return false;
    this.pending = null;
    p.settle({ approved, by });
    this.broadcast({ kind: 'approval', approval: null });
    return true;
  }

  private approvals(): ApprovalBroker {
    return {
      request: (req: ApprovalRequest) =>
        new Promise((settle) => {
          const waits = this.router.recording !== null && !this.active?.summary.agent;
          this.pending = { ...req, expiresAt: waits ? null : Date.now() + this.limits.approvalTimeoutMs, settle };
          if (this.active) this.setStatus(this.active, 'waiting_approval');
          this.broadcast({ kind: 'approval', approval: this.pendingView() });
          if (waits) this.broadcast({ kind: 'state', state: this.stateFrame() });
        }),
    };
  }

  private setStatus(run: ActiveRun, status: string): void {
    run.summary.status = status;
    this.broadcast({ kind: 'run', run: run.summary });
  }

  /**
   * The incident an outside agent is working on. The built-in agents stay out of this
   * session from the first call on.
   */
  outside(agent: string): OutsideIncident | null {
    this.autoRespond = false;
    if (this.outsideIncident && !this.outsideIncident.over && this.active) return this.outsideIncident;
    const run = this.open();
    if (!run) return null;
    run.summary.agent = agent;
    const ctx = new RunContext(run.id, this.deps(run));
    const incident = new OutsideIncident(ctx, agent, {
      finish: (outcome) => {
        run.summary.outcome = outcome;
        run.summary.status = outcome.status;
        this.journal.updateRun(run.id, { status: outcome.status, meta: { outcome } });
        this.closeRun(run);
      },
    });
    this.outsideIncident = incident;
    return incident;
  }

  /** Starts an incident run. Returns null when one is already running or the session has used its quota. */
  startRun(): RunSummary | null {
    const run = this.open();
    if (!run) return null;
    this.supervise(run);
    return run.summary;
  }

  private supervise(run: ActiveRun, fromDisk = false): void {
    const { id, summary } = run;
    superviseRun(id, this.deps(run), { restartDelayMs: 2500, fromDisk })
      .then((outcome) => {
        summary.outcome = outcome;
        summary.status = outcome.status;
        if (outcome.status !== 'resolved' && this.active === run) this.hold = true;
      })
      .catch((e: unknown) => {
        summary.status = e instanceof RunCancelled ? 'cancelled' : 'failed';
        if (e instanceof RunCancelled) return;
        summary.error = e instanceof Error ? e.message : String(e);
        if (this.active === run) this.hold = true;
        console.error(`[run ${id}] failed`, e);
      })
      .finally(() => this.closeRun(run));
  }

  private open(): ActiveRun | null {
    if (this.active || this.closed) return null;
    if (this.runs.length >= this.limits.maxRunsPerSession) {
      this.hold = true;
      this.broadcast({ kind: 'notice', text: `This session has used its ${this.limits.maxRunsPerSession} runs. Reload the page to start a new session.` });
      return null;
    }
    const id = `inc_${crypto.randomUUID().slice(0, 8)}`;
    const signal = { cancelled: false };
    const summary: RunSummary = { id, status: 'running', startedAt: Date.now(), startedAtT: this.world.t, outcome: null, stats: null, error: null };
    const run: ActiveRun = { id, signal, summary };
    this.active = run;
    this.runs.push(summary);
    if (this.runs.length > 30) this.runs.shift();
    this.journal.createRun({ id, sessionId: this.id, createdAt: summary.startedAt, status: 'running', meta: { mode: this.mode } });
    this.save();
    this.broadcast({ kind: 'run', run: summary });
    return run;
  }

  private closeRun(run: ActiveRun): void {
    run.summary.stats = runStats(this.journal.read(run.id));
    if (this.active === run) this.active = null;
    this.save();
    this.broadcast({ kind: 'run', run: run.summary });
    this.broadcast({ kind: 'runbooks', runbooks: this.runbooks() });
  }

  private deps(run: ActiveRun): RunDeps {
    return {
      journal: this.journal,
      world: () => this.world,
      clock: this.clock(run.signal),
      router: this.router,
      chaos: this.chaos,
      approvals: this.approvals(),
      memory: this.memory,
      mode: () => this.mode,
      ask: () => this.ask,
      signal: run.signal,
      checkpoint: () => this.save(),
      limits: { maxCalls: this.limits.runCalls, maxTokens: this.limits.runTokens },
      onEvent: (ev) => {
        if (ev.type === 'runtime') this.setStatus(run, (ev.data as { kind: string }).kind === 'crashed' ? 'crashed' : 'running');
        if (ev.type === 'approval' && (ev.data as { state: string }).state !== 'requested' && run.summary.status === 'waiting_approval') this.setStatus(run, 'running');
        if (visible(ev)) this.broadcast({ kind: 'event', ev });
      },
    };
  }

  close(): void {
    this.closed = true;
    this.cancelRun();
    this.stopTimer();
    this.listeners.clear();
  }
}

/** Journal bookkeeping is not shown live; the full journal is available as a download. */
export function visible(ev: JournalEvent): boolean {
  return ev.type !== 'step.start' && ev.type !== 'step.done' && ev.type !== 'snapshot';
}

export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  private readonly stopSweeper: () => void;

  constructor(
    private readonly journal: JournalStore,
    private readonly router: LlmRouter,
    readonly limits: Limits,
  ) {
    this.stopSweeper = every(30_000, () => this.sweep());
  }

  get size(): number {
    return this.sessions.size;
  }

  create(): Session | null {
    this.sweep();
    if (this.sessions.size >= this.limits.maxSessions) return null;
    const s = new Session(this.journal, this.router, this.limits);
    this.sessions.set(s.id, s);
    return s;
  }

  /** Picks up every incident that was going on when the last process ended. Returns how many. */
  goOn(): number {
    return (this.journal.activeSessions?.() ?? []).filter((id) => this.restore(id) !== null).length;
  }

  private restore(id: string): Session | null {
    if (this.sessions.size >= this.limits.maxSessions) return null;
    const saved = this.journal.loadSession?.(id) as SavedSession | null | undefined;
    if (!saved) return null;
    const s = new Session(this.journal, this.router, this.limits, { saved });
    this.sessions.set(id, s);
    return s;
  }

  get(id: string): Session | null {
    const s = this.sessions.get(id) ?? this.restore(id);
    if (s) s.lastSeenAt = Date.now();
    return s;
  }

  private sweep(): void {
    const now = Date.now();
    for (const [id, s] of this.sessions) {
      if (s.listeners.size > 0) s.lastSeenAt = now;
      else if (now - s.lastSeenAt > this.limits.sessionIdleMs) {
        s.close();
        this.sessions.delete(id);
        this.journal.dropSession?.(id);
      }
    }
  }

  closeAll(): void {
    this.stopSweeper();
    for (const s of this.sessions.values()) {
      if (this.journal.saveSession) s.suspend();
      else s.close();
    }
    this.sessions.clear();
  }
}
