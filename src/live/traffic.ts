/**
 * Real HTTP requests, and a monitor that looks at them from the outside.
 *
 * Production gets made-up visitors. Copies get the requests production just got,
 * at the same distance from each other.
 */
import { Agent, request } from 'node:http';

export interface Recorded {
  /** Milliseconds since the start of the recording. */
  at: number;
  method: 'GET' | 'POST';
  path: string;
  body?: string;
}

/** What one second of traffic looked like to the visitors. */
export interface Second {
  ok: number;
  total: number;
  p95: number;
  backlog: number;
}

/** Repeatable random numbers (mulberry32). */
function random(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One minute of visitors: half browse, some search (a few with a typo), some buy (a few with a coupon). */
export function visitors(seed: number, rps: number): Recorded[] {
  const r = random(seed);
  const out: Recorded[] = [];
  for (let at = 0; at < 60_000; at += (-Math.log(1 - r()) / rps) * 1000) {
    const x = r();
    if (x < 0.45) out.push({ at, method: 'GET', path: `/browse?page=${Math.floor(r() * 2000)}` });
    else if (x < 0.8) out.push({ at, method: 'GET', path: `/search?category=cat-${Math.floor(r() * 5000)}${r() < 0.05 ? 'x' : ''}` });
    else out.push({ at, method: 'POST', path: '/checkout', body: JSON.stringify({ product: 1 + Math.floor(r() * 5000), quantity: 1, coupon: r() < 0.3 ? { code: 'welcome' } : null }) });
  }
  return out;
}

const SLOT_MS = 25;
const TIMEOUT_MS = 2000;

/** Sends a recording to one port, over and over, and measures every second of it. */
export class Load {
  readonly seconds: Second[] = [];
  private readonly agent = new Agent({ keepAlive: true, maxSockets: 64 });
  private readonly started = performance.now();
  private readonly timers: NodeJS.Timeout[];
  private readonly lengthMs: number;
  private ok = 0;
  private times: number[] = [];
  private backlog = 0;
  private sentUntil = 0;
  private readonly sent: Recorded[] = [];

  constructor(
    private readonly port: number,
    private readonly recording: Recorded[],
    lengthMs: number,
  ) {
    this.lengthMs = lengthMs;
    this.timers = [setInterval(() => this.send(), SLOT_MS), setInterval(() => this.closeSecond(), 1000)];
  }

  private send(): void {
    const until = performance.now() - this.started;
    const { recording, lengthMs } = this;
    for (let round = Math.floor(this.sentUntil / lengthMs); round * lengthMs < until; round++) {
      for (const q of recording) {
        const at = round * lengthMs + q.at;
        if (at >= this.sentUntil && at < until) {
          this.one(q);
          this.sent.push({ ...q, at });
        }
      }
    }
    this.sentUntil = until;
    while (this.sent.length > 0 && this.sent[0]!.at < until - 15_000) this.sent.shift();
  }

  /** The requests of the last few seconds, ready to be sent again somewhere else. */
  record(lastMs: number): Recorded[] {
    const from = this.sentUntil - lastMs;
    return this.sent.filter((q) => q.at >= from).map((q) => ({ ...q, at: q.at - from }));
  }

  private one(q: Recorded): void {
    const t0 = performance.now();
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (ok) this.ok += 1;
      this.times.push(performance.now() - t0);
    };
    const req = request({ host: '127.0.0.1', port: this.port, method: q.method, path: q.path, agent: this.agent, timeout: TIMEOUT_MS }, (res) => {
      res.resume();
      res.on('end', () => done((res.statusCode ?? 500) < 500));
      res.on('error', () => done(false));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => done(false));
    req.end(q.body);
  }

  private closeSecond(): void {
    const t = this.times.sort((a, b) => a - b);
    this.seconds.push({ ok: this.ok, total: t.length, p95: Math.round(t[Math.floor(t.length * 0.95)] ?? 0), backlog: this.backlog });
    this.ok = 0;
    this.times = [];
    fetch(`http://127.0.0.1:${this.port}/stats`, { signal: AbortSignal.timeout(900) })
      .then((r) => r.json() as Promise<{ queue_depth: number }>)
      .then((s) => (this.backlog = s.queue_depth))
      .catch(() => {});
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.agent.destroy();
  }
}

export interface Rule {
  id: string;
  title: string;
  /** How far the value misses the objective, 0 when it is met. */
  miss: (s: Second) => number;
}

export const RULES: Rule[] = [
  { id: 'success', title: 'Fewer than 97% of requests succeed', miss: (s) => (s.total === 0 ? 1 : Math.max(0, 0.97 - s.ok / s.total) / 0.97) },
  { id: 'latency', title: 'Slowest 5% take longer than 500 ms', miss: (s) => Math.min(1, Math.max(0, s.p95 / 500 - 1) / 3) },
  { id: 'backlog', title: 'More than 50 orders are waiting', miss: (s) => Math.min(1, Math.max(0, s.backlog / 50 - 1) / 3) },
];

const WINDOW_S = 3;
const FOR_S = 2;

function window(seconds: Second[], end: number): Second {
  const w = seconds.slice(Math.max(0, end - WINDOW_S + 1), end + 1);
  const sum = (f: (s: Second) => number) => w.reduce((a, s) => a + f(s), 0);
  return { ok: sum((s) => s.ok), total: sum((s) => s.total), p95: sum((s) => s.p95) / w.length, backlog: w[w.length - 1]!.backlog };
}

/** Alerts that fire in a given second: the last three seconds miss the objective, two seconds in a row. */
export function firing(seconds: Second[], i: number): string[] {
  if (i < WINDOW_S) return [];
  return RULES.filter((r) => Array.from({ length: FOR_S }, (_, k) => r.miss(window(seconds, i - k)) > 0).every(Boolean)).map((r) => r.id);
}

/** Whether that second alone met every objective. */
export const healthy = (s: Second): boolean => RULES.every((r) => r.miss(s) === 0);

/** How far the objectives were missed over the last seconds, 0 when all were met. */
export const deficitAt = (seconds: Second[], i: number): number => Math.round(RULES.reduce((a, r) => a + r.miss(window(seconds, i)), 0) * 1000) / 1000;
