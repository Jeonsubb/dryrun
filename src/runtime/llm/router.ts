/**
 * The model router: one call in, one answer out, whatever the providers do.
 *
 * In order: client-side rate limit, per-provider circuit breaker, timeout, one
 * retry with backoff (or the provider's Retry-After), fail-over to the next
 * provider, optional hedged request for slow calls, and finally the offline
 * rule-based planner. Every attempt is reported so that it lands in the journal.
 */
import { LlmHttpError, type LlmAttempt, type LlmProvider, type LlmRequest, type LlmResult, type OfflinePlanner, type RecordingInfo } from './types.js';

export interface ChaosCounters {
  /** Next N calls to the first provider get an injected 429. */
  llmRateLimit: number;
  /** Next N answers are cut off mid-JSON. */
  llmGarbage: number;
}

export interface RunBudget {
  calls: number;
  tokens: number;
  maxCalls: number;
  maxTokens: number;
}

export interface CallHooks {
  onAttempt?: (a: LlmAttempt) => void;
  chaos?: ChaosCounters;
  budget?: RunBudget;
  /** Skip the providers and answer with the offline planner. */
  offlineOnly?: boolean;
  /** The clock of the run. A recorded answer takes its time on it. */
  clock?: { pass(seconds: number): Promise<void> };
}

export interface RouterOptions {
  providers: LlmProvider[];
  offline: OfflinePlanner;
  timeoutMs?: { fast: number; smart: number };
  /** Start a second provider when the first has not answered after this long. 0 disables hedging. */
  hedgeMs?: number;
  dailyTokenBudget?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
}

interface Breaker {
  failures: number;
  openUntil: number;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

/** Waiting this long for a slot beats answering without a model. */
const MAX_RATE_WAIT_MS = 8000;
const MAX_RETRY_AFTER_MS = 2000;

export class LlmRouter {
  private readonly breakers = new Map<string, Breaker>();
  private readonly buckets = new Map<string, Bucket>();
  private readonly slots = new Map<string, { used: number; queue: (() => void)[] }>();
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly timeoutMs: { fast: number; smart: number };
  private chain: LlmProvider[];
  private day = '';
  private tokensToday = 0;
  readonly stats = { calls: 0, offlineCalls: 0, failovers: 0, retries: 0, hedges: 0, inputTokens: 0, outputTokens: 0 };

  constructor(private readonly opts: RouterOptions) {
    this.chain = opts.providers;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
    this.timeoutMs = opts.timeoutMs ?? { fast: 20000, smart: 45000 };
  }

  get providers(): LlmProvider[] {
    return this.chain;
  }

  /** Swaps the providers while the server is running. What was learned about the old ones is forgotten. */
  use(providers: LlmProvider[]): void {
    this.chain = providers;
    this.breakers.clear();
    this.buckets.clear();
  }

  /** The recording that answers, when no live model is connected. */
  get recording(): RecordingInfo | null {
    return this.chain.length > 0 && this.chain.every((p) => p.recording) ? this.chain[0]!.recording! : null;
  }

  /** What the UI shows as the active model setup. */
  describe(): { provider: string; fast: string; smart: string; circuit: 'closed' | 'open' }[] {
    return this.chain.map((p) => ({
      provider: p.id,
      fast: p.models.fast,
      smart: p.models.smart,
      circuit: this.breakerOpen(p.id) ? 'open' : 'closed',
    }));
  }

  private breakerOpen(id: string): boolean {
    const b = this.breakers.get(id);
    return !!b && b.openUntil > this.now();
  }

  private recordFailure(id: string, hard: boolean): void {
    const b = this.breakers.get(id) ?? { failures: 0, openUntil: 0 };
    b.failures += 1;
    if (hard) b.openUntil = this.now() + 10 * 60_000;
    else if (b.failures >= 3) b.openUntil = this.now() + 30_000;
    this.breakers.set(id, b);
  }

  private recordSuccess(id: string): void {
    this.breakers.set(id, { failures: 0, openUntil: 0 });
  }

  /** Token bucket per model, because that is how providers count. Returns how long the caller has to wait for a slot. */
  private rateWaitMs(p: LlmProvider, model: string): number {
    const now = this.now();
    const key = `${p.id}/${model}`;
    const b = this.buckets.get(key) ?? { tokens: p.rpm, updatedAt: now };
    b.tokens = Math.min(p.rpm, b.tokens + ((now - b.updatedAt) / 60_000) * p.rpm);
    b.updatedAt = now;
    this.buckets.set(key, b);
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return 0;
    }
    return Math.ceil(((1 - b.tokens) / p.rpm) * 60_000);
  }

  /** Waits for a free slot at a provider that only handles a few requests at once. Returns how to give it back. */
  private async slot(p: LlmProvider): Promise<() => void> {
    if (!p.parallel) return () => {};
    const s = this.slots.get(p.id) ?? { used: 0, queue: [] };
    this.slots.set(p.id, s);
    if (s.used < p.parallel) s.used += 1;
    else await new Promise<void>((go) => s.queue.push(go));
    return () => {
      const next = s.queue.shift();
      if (next) next();
      else s.used -= 1;
    };
  }

  private overDailyBudget(): boolean {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (day !== this.day) {
      this.day = day;
      this.tokensToday = 0;
    }
    return this.opts.dailyTokenBudget !== undefined && this.tokensToday >= this.opts.dailyTokenBudget;
  }

  private answerOffline(req: LlmRequest, attempts: LlmAttempt[]): LlmResult {
    const started = this.now();
    const text = this.opts.offline(req);
    this.stats.calls += 1;
    this.stats.offlineCalls += 1;
    return {
      text,
      provider: 'offline',
      model: 'rule-planner',
      inputTokens: 0,
      outputTokens: 0,
      latencyMs: this.now() - started,
      attempts,
      offline: true,
    };
  }

  private async once(
    p: LlmProvider,
    req: LlmRequest,
    hooks: CallHooks,
    attempts: LlmAttempt[],
    meta: { waitedMs: number; hedge: boolean; inject: boolean; outer?: AbortSignal },
  ): Promise<{ text: string; inputTokens: number; outputTokens: number; model: string; latencyMs: number }> {
    const model = p.models[req.tier];
    const started = this.now();
    const record = (ok: boolean, status: number | null, error: string | null, injected: boolean) => {
      const a: LlmAttempt = { provider: p.id, model, ok, status, error, latencyMs: this.now() - started, injected, waitedMs: meta.waitedMs, hedge: meta.hedge };
      attempts.push(a);
      hooks.onAttempt?.(a);
    };
    if (meta.inject && hooks.chaos && hooks.chaos.llmRateLimit > 0) {
      hooks.chaos.llmRateLimit -= 1;
      record(false, 429, 'injected by chaos panel: 429 rate_limited', true);
      throw new LlmHttpError('injected 429', 429, 600);
    }
    const release = await this.slot(p);
    const ctl = new AbortController();
    const limitMs = p.timeoutMs ?? this.timeoutMs[req.tier];
    const timer = setTimeout(() => ctl.abort(new Error('timeout')), limitMs);
    const onOuterAbort = () => ctl.abort(new Error('cancelled'));
    meta.outer?.addEventListener('abort', onOuterAbort, { once: true });
    try {
      const ans = await p.call({
        model,
        messages: req.messages,
        maxTokens: req.maxTokens,
        temperature: req.temperature ?? 0.2,
        json: true,
        signal: ctl.signal,
        pass: hooks.clock && ((seconds) => hooks.clock!.pass(seconds)),
      });
      record(true, 200, null, false);
      this.recordSuccess(p.id);
      return { ...ans, model, latencyMs: ans.latencyMs ?? this.now() - started };
    } catch (e) {
      const cancelled = meta.outer?.aborted === true;
      const timedOut = ctl.signal.aborted && !cancelled;
      const status = e instanceof LlmHttpError ? e.status : null;
      const msg = cancelled ? 'cancelled (the other request answered first)' : timedOut ? `timeout after ${limitMs}ms` : String((e as Error).message ?? e);
      record(false, status, msg.slice(0, 240), false);
      if (!cancelled && !p.recording) this.recordFailure(p.id, status === 401 || status === 403 || status === 404);
      if (e instanceof LlmHttpError) throw e;
      throw new LlmHttpError(msg, status);
    } finally {
      clearTimeout(timer);
      release();
      meta.outer?.removeEventListener('abort', onOuterAbort);
    }
  }

  async complete(req: LlmRequest, hooks: CallHooks = {}): Promise<LlmResult> {
    const attempts: LlmAttempt[] = [];
    const started = this.now();
    const b = hooks.budget;
    const chain = this.chain.filter((p) => !p.knows || p.knows(req.messages));
    if (hooks.offlineOnly || chain.length === 0) return this.answerOffline(req, attempts);
    if (b && (b.calls >= b.maxCalls || b.tokens >= b.maxTokens)) {
      const a: LlmAttempt = { provider: 'budget', model: '-', ok: false, status: null, error: `run budget reached (${b.calls} calls, ${b.tokens} tokens)`, latencyMs: 0, injected: false, waitedMs: 0, hedge: false };
      attempts.push(a);
      hooks.onAttempt?.(a);
      return this.answerOffline(req, attempts);
    }
    if (this.overDailyBudget()) {
      const a: LlmAttempt = { provider: 'budget', model: '-', ok: false, status: null, error: 'daily token budget reached', latencyMs: 0, injected: false, waitedMs: 0, hedge: false };
      attempts.push(a);
      hooks.onAttempt?.(a);
      return this.answerOffline(req, attempts);
    }

    for (let i = 0; i < chain.length; i++) {
      const p = chain[i]!;
      if (this.breakerOpen(p.id)) {
        const a: LlmAttempt = { provider: p.id, model: p.models[req.tier], ok: false, status: null, error: 'circuit open: skipped', latencyMs: 0, injected: false, waitedMs: 0, hedge: false };
        attempts.push(a);
        hooks.onAttempt?.(a);
        continue;
      }
      let waitedMs = 0;
      for (let attempt = 0; attempt < 2; attempt++) {
        const rateWait = this.rateWaitMs(p, p.models[req.tier]);
        if (rateWait > MAX_RATE_WAIT_MS) {
          const a: LlmAttempt = { provider: p.id, model: p.models[req.tier], ok: false, status: null, error: `client rate limit: next slot in ${rateWait}ms`, latencyMs: 0, injected: false, waitedMs: 0, hedge: false };
          attempts.push(a);
          hooks.onAttempt?.(a);
          break;
        }
        if (rateWait > 0) {
          await this.sleep(rateWait);
          waitedMs += rateWait;
        }
        try {
          const partner = this.opts.hedgeMs && attempt === 0 ? chain.slice(i + 1).find((q) => !this.breakerOpen(q.id)) : undefined;
          const ans = partner
            ? await this.hedged(p, partner, req, hooks, attempts, { waitedMs, inject: i === 0 })
            : { ...(await this.once(p, req, hooks, attempts, { waitedMs, hedge: false, inject: i === 0 })), provider: p.id };
          let text = ans.text;
          if (hooks.chaos && hooks.chaos.llmGarbage > 0) {
            hooks.chaos.llmGarbage -= 1;
            text = text.slice(0, Math.max(12, Math.floor(text.length * 0.4))) + ' <<<stream cut>>>';
          }
          this.stats.calls += 1;
          this.stats.inputTokens += ans.inputTokens;
          this.stats.outputTokens += ans.outputTokens;
          if (!p.recording) this.tokensToday += ans.inputTokens + ans.outputTokens;
          if (b) {
            b.calls += 1;
            b.tokens += ans.inputTokens + ans.outputTokens;
          }
          return {
            text,
            provider: ans.provider,
            model: ans.model,
            inputTokens: ans.inputTokens,
            outputTokens: ans.outputTokens,
            latencyMs: p.recording ? ans.latencyMs : this.now() - started,
            attempts,
            offline: false,
            ...(p.recording ? { recorded: true } : {}),
          };
        } catch (e) {
          const err = e as LlmHttpError;
          const status = err.status;
          const retryable = status === null || status === 429 || status >= 500 || status === 408;
          if (!retryable || attempt === 1) break;
          const wait =
            status === 429
              ? err.retryAfterMs !== null && err.retryAfterMs <= MAX_RETRY_AFTER_MS
                ? err.retryAfterMs
                : -1
              : 300 + Math.floor(this.random() * 400);
          if (wait < 0) break;
          this.stats.retries += 1;
          await this.sleep(wait);
          waitedMs = wait;
        }
      }
      if (i < chain.length - 1) this.stats.failovers += 1;
    }
    this.stats.failovers += 1;
    return this.answerOffline(req, attempts);
  }

  /** Runs the primary and, if it is slow, a second provider. The first success wins. */
  private async hedged(
    primary: LlmProvider,
    partner: LlmProvider,
    req: LlmRequest,
    hooks: CallHooks,
    attempts: LlmAttempt[],
    meta: { waitedMs: number; inject: boolean },
  ): Promise<{ text: string; inputTokens: number; outputTokens: number; model: string; latencyMs: number; provider: string }> {
    const cancelA = new AbortController();
    const cancelB = new AbortController();
    type Settled = { ok: true; v: Awaited<ReturnType<LlmRouter['once']>>; provider: string } | { ok: false; e: unknown };
    const a: Promise<Settled> = this.once(primary, req, hooks, attempts, { ...meta, hedge: false, outer: cancelA.signal }).then(
      (v) => ({ ok: true as const, v, provider: primary.id }),
      (e) => ({ ok: false as const, e }),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const delay = new Promise<'slow'>((r) => {
      timer = setTimeout(() => r('slow'), this.opts.hedgeMs);
    });
    const first = await Promise.race([a, delay]);
    clearTimeout(timer);
    if (first !== 'slow') {
      if (first.ok) return { ...first.v, provider: first.provider };
      throw first.e;
    }
    this.stats.hedges += 1;
    const bPromise: Promise<Settled> = this.once(partner, req, hooks, attempts, { waitedMs: 0, hedge: true, inject: false, outer: cancelB.signal }).then(
      (v) => ({ ok: true as const, v, provider: partner.id }),
      (e) => ({ ok: false as const, e }),
    );
    const firstDone = await Promise.race([
      a.then((r) => ({ r, who: 'a' as const })),
      bPromise.then((r) => ({ r, who: 'b' as const })),
    ]);
    if (firstDone.r.ok) {
      (firstDone.who === 'a' ? cancelB : cancelA).abort();
      return { ...firstDone.r.v, provider: firstDone.r.provider };
    }
    // The first to settle failed: the other one decides.
    const second = firstDone.who === 'a' ? await bPromise : await a;
    if (second.ok) return { ...second.v, provider: second.provider };
    const ra = await a;
    throw ra.ok ? second.e : ra.e;
  }
}
