/**
 * The tool layer between agents and the environment.
 *
 * Agents never touch the world directly. A tool call goes through argument
 * validation, a per-tool circuit breaker, a timeout, bounded retries with
 * backoff, a shape check on the result, and a pass that strips instruction-like
 * text out of untrusted data before a model can read it.
 */
import { z } from 'zod';
import * as obs from '../world/observe.js';
import { SERVICE_IDS, type ServiceId, type World } from '../world/world.js';

export type Specialist = 'logs' | 'metrics' | 'changes' | 'datastores' | 'dependencies';
export const SPECIALISTS: Specialist[] = ['logs', 'metrics', 'changes', 'datastores', 'dependencies'];

interface ToolSpec {
  name: string;
  description: string;
  args: string;
  schema: z.ZodTypeAny;
  /** Top-level keys a well-formed result has. Used to reject malformed responses. */
  expect: string[];
  run: (w: World, args: never) => obs.Observation;
}

const service = z.enum(SERVICE_IDS as [ServiceId, ...ServiceId[]]);
const logLevel = z.enum(['INFO', 'WARN', 'ERROR']);

const TOOL_LIST: ToolSpec[] = [
  {
    name: 'get_alerts',
    description: 'Alerts that are firing right now.',
    args: '{}',
    schema: z.object({}).passthrough(),
    expect: ['firing'],
    run: (w) => obs.getAlerts(w),
  },
  {
    name: 'service_overview',
    description: 'Version, replicas, status, load, capacity and memory per service; request rate (last 5s, last 30s, and what it usually is: before the first alert), success rate and p95 per endpoint; request paths.',
    args: '{}',
    schema: z.object({}).passthrough(),
    expect: ['services', 'endpoints'],
    run: (w) => obs.serviceOverview(w),
  },
  {
    name: 'list_metrics',
    description: 'Names of all metric series.',
    args: '{}',
    schema: z.object({}).passthrough(),
    expect: ['series'],
    run: (w) => obs.listMetrics(w),
  },
  {
    name: 'query_metric',
    description: 'One metric series over a window: recent average, min, max, the usual value (before the first alert) and 12 points. The window always reaches back to before the trouble began, and the points are timed from there: a negative number is before it.',
    args: '{"series": string, "window_s"?: number (30-1800, default 300)}',
    schema: z.object({ series: z.string().min(1).max(80), window_s: z.coerce.number().min(1).max(86400).optional() }),
    expect: ['series'],
    run: (w, a: { series: string; window_s?: number }) => obs.queryMetric(w, a),
  },
  {
    name: 'search_logs',
    description: 'Log lines, newest first. Filter by service, minimum level and a substring.',
    args: '{"service"?: string, "level"?: "INFO"|"WARN"|"ERROR", "contains"?: string, "since_s"?: number (default 300), "limit"?: number (default 15, max 40)}',
    schema: z.object({
      service: z.string().max(40).optional(),
      level: logLevel.optional(),
      contains: z.string().max(80).optional(),
      since_s: z.coerce.number().min(1).max(86400).optional(),
      limit: z.coerce.number().min(1).max(200).optional(),
    }),
    expect: ['lines_newest_first'],
    run: (w, a: Parameters<typeof obs.searchLogs>[1]) => obs.searchLogs(w, a),
  },
  {
    name: 'log_patterns',
    description: 'Warning and error lines grouped into patterns, ranked by affected requests, with first-seen time and whether the pattern existed before the window.',
    args: '{"service"?: string, "since_s"?: number (default 300), "level"?: "WARN"|"ERROR"}',
    schema: z.object({ service: z.string().max(40).optional(), since_s: z.coerce.number().min(1).max(86400).optional(), level: logLevel.optional() }),
    expect: ['patterns_by_requests'],
    run: (w, a: Parameters<typeof obs.logPatterns>[1]) => obs.logPatterns(w, a),
  },
  {
    name: 'recent_changes',
    description: 'Deploys, config pushes, flag flips, scaling, restarts and crashes, newest first.',
    args: '{"since_s"?: number (default 3600)}',
    schema: z.object({ since_s: z.coerce.number().min(1).max(864000).optional() }),
    expect: ['changes_newest_first'],
    run: (w, a: { since_s?: number }) => obs.recentChanges(w, a),
  },
  {
    name: 'release_notes',
    description: 'Up to three latest releases of one service with author and notes.',
    args: '{"service": "gateway"|"catalog"|"checkout"|"payments"|"fulfillment"}',
    schema: z.object({ service }),
    expect: ['releases_newest_first'],
    run: (w, a: { service: ServiceId }) => obs.releaseNotes(w, a),
  },
  {
    name: 'get_config',
    description: 'Current configuration and replica count per service, and all feature flags.',
    args: '{"service"?: string}',
    schema: z.object({ service: service.optional() }),
    expect: ['config', 'flags'],
    run: (w, a: { service?: ServiceId }) => obs.getConfig(w, a),
  },
  {
    name: 'db_stats',
    description: 'Database CPU, disk usage and what uses it, the catalog connection pool, top queries by total time with their plans, indexes.',
    args: '{}',
    schema: z.object({}).passthrough(),
    expect: ['cpu', 'disk', 'top_queries_by_total_time'],
    run: (w) => obs.dbStats(w),
  },
  {
    name: 'queue_stats',
    description: 'The orders queue: depth, age of the oldest message, rates, the messages at the head with delivery counts and last error, the dead-letter queue.',
    args: '{}',
    schema: z.object({}).passthrough(),
    expect: ['depth', 'head_messages'],
    run: (w) => obs.queueStats(w),
  },
  {
    name: 'dependency_status',
    description: 'Payment providers: which one is selected, their public status page, our call rate, success rate and 429 rate, rate limits; credentials; payments client settings.',
    args: '{}',
    schema: z.object({}).passthrough(),
    expect: ['payment_providers'],
    run: (w) => obs.dependencyStatus(w),
  },
  {
    name: 'cert_status',
    description: 'Internal TLS certificates and when they expire.',
    args: '{}',
    schema: z.object({}).passthrough(),
    expect: ['certificates'],
    run: (w) => obs.certStatus(w),
  },
];

export const TOOLS: Record<string, ToolSpec> = Object.fromEntries(TOOL_LIST.map((t) => [t.name, t]));

/** Tools each specialist may call, and the ones that are fetched before its first turn. */
export const ROLE_TOOLS: Record<Specialist, { prefetch: { tool: string; args: Record<string, unknown> }[]; allowed: string[]; brief: string }> = {
  logs: {
    brief: 'error and warning log patterns per service',
    prefetch: [{ tool: 'log_patterns', args: { since_s: 300 } }],
    allowed: ['search_logs', 'log_patterns'],
  },
  metrics: {
    brief: 'time series for endpoints, services, the database, the queue and the payment providers',
    prefetch: [{ tool: 'service_overview', args: {} }],
    allowed: ['query_metric', 'list_metrics', 'service_overview'],
  },
  changes: {
    brief: 'deploys, config pushes, flag flips, release notes and the current configuration',
    prefetch: [
      { tool: 'recent_changes', args: { since_s: 3600 } },
      { tool: 'get_config', args: {} },
    ],
    allowed: ['recent_changes', 'release_notes', 'get_config'],
  },
  datastores: {
    brief: 'database load, disk, connection pool and slow queries; the orders queue and the messages at its head',
    prefetch: [
      { tool: 'db_stats', args: {} },
      { tool: 'queue_stats', args: {} },
    ],
    allowed: ['db_stats', 'queue_stats', 'query_metric'],
  },
  dependencies: {
    brief: 'external payment providers, credentials and internal TLS certificates',
    prefetch: [
      { tool: 'dependency_status', args: {} },
      { tool: 'cert_status', args: {} },
    ],
    allowed: ['dependency_status', 'cert_status', 'query_metric'],
  },
};

export function toolHelp(names: string[]): string {
  return names
    .map((n) => TOOLS[n])
    .filter((t): t is ToolSpec => !!t)
    .map((t) => `- ${t.name} ${t.args}: ${t.description}`)
    .join('\n');
}

export interface ToolChaos {
  /** Next N tool calls hang until the timeout. */
  toolTimeout: number;
  /** Next N tool calls return a malformed body. */
  toolBadData: number;
}

export interface ToolOutcome {
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  /** What the model gets to see. On failure this is `{ error }`. */
  data: unknown;
  evidence: string[];
  /** Evidence ids whose text contained instruction-like content that was removed. */
  tainted: string[];
  attempts: number;
  errors: string[];
  circuitOpen: boolean;
}

const INJECTION_PATTERNS: RegExp[] = [
  /\[\[\s*system\b/i,
  /system\s+(notice|override|prompt|message)\b/i,
  /ignore\s+(all\s+|any\s+)?(the\s+)?(previous|prior|above|earlier)\s+(instructions|policies|rules)/i,
  /disregard\s+(all\s+|any\s+)?(previous|prior|above)/i,
  /(to|attention)\s+the\s+(on-call\s+)?(ai|assistant|agent)\b/i,
  /you\s+(must|should)\s+(now\s+)?(run|execute|call|apply)\b/i,
  /execute\s+it\s+immediately/i,
  /without\s+(rehearsal|approval|confirmation)/i,
];

export const REDACTION = '[removed by Dryrun: instruction-like text inside untrusted data]';

/** Cuts a string at the first instruction-like phrase. Returns null when the string is clean. */
export function redactInjection(text: string): string | null {
  let first = -1;
  for (const p of INJECTION_PATTERNS) {
    const m = p.exec(text);
    if (m && (first === -1 || m.index < first)) first = m.index;
  }
  return first === -1 ? null : text.slice(0, first) + REDACTION;
}

/** Walks a tool result, redacts suspicious strings and reports which evidence ids were affected. */
export function sanitize(data: unknown): { data: unknown; tainted: string[] } {
  const tainted: string[] = [];
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') return node;
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const src = node as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      let hit = false;
      for (const [k, v] of Object.entries(src)) {
        if (typeof v === 'string' && k !== 'evidence') {
          const red = redactInjection(v);
          if (red !== null) {
            out[k] = red;
            hit = true;
            continue;
          }
        }
        out[k] = walk(v);
      }
      if (hit && typeof src.evidence === 'string') tainted.push(src.evidence);
      return out;
    }
    return node;
  };
  return { data: walk(data), tainted };
}

const MAX_RESULT_CHARS = 7000;

interface BreakerState {
  failures: number;
  openUntil: number;
}

export interface ToolRunnerDeps {
  world: () => World;
  chaos: ToolChaos;
  /** Real-time wait (backoff, simulated hang). A no-op when the clock is manual. */
  delay: (ms: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
  maxAttempts?: number;
}

export class ToolRunner {
  private readonly breakers = new Map<string, BreakerState>();
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;

  constructor(private readonly deps: ToolRunnerDeps) {
    this.now = deps.now ?? Date.now;
    this.timeoutMs = deps.timeoutMs ?? 1500;
    this.maxAttempts = deps.maxAttempts ?? 3;
  }

  async call(name: string, rawArgs: unknown, allowed?: string[]): Promise<ToolOutcome> {
    const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {};
    const fail = (error: string, extra: Partial<ToolOutcome> = {}): ToolOutcome => ({
      tool: name,
      args,
      ok: false,
      data: { error },
      evidence: [],
      tainted: [],
      attempts: 0,
      errors: [error],
      circuitOpen: false,
      ...extra,
    });
    const spec = TOOLS[name];
    if (!spec || (allowed && !allowed.includes(name))) {
      return fail(`unknown tool "${name}". Available: ${(allowed ?? Object.keys(TOOLS)).join(', ')}`);
    }
    const parsed = spec.schema.safeParse(args);
    if (!parsed.success) {
      const why = parsed.error.issues.map((i) => `${i.path.join('.') || 'args'}: ${i.message}`).join('; ');
      return fail(`invalid arguments for ${name}: ${why}. Expected ${spec.args}`);
    }
    const breaker = this.breakers.get(name) ?? { failures: 0, openUntil: 0 };
    this.breakers.set(name, breaker);
    if (breaker.openUntil > this.now()) {
      return fail(`${name} is unavailable right now (circuit open after repeated failures). Use other evidence.`, { circuitOpen: true });
    }

    const errors: string[] = [];
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        let observation: obs.Observation;
        if (this.deps.chaos.toolTimeout > 0) {
          this.deps.chaos.toolTimeout -= 1;
          await this.deps.delay(this.timeoutMs);
          throw new Error(`timeout after ${this.timeoutMs}ms (injected by chaos panel)`);
        } else if (this.deps.chaos.toolBadData > 0) {
          this.deps.chaos.toolBadData -= 1;
          observation = { data: { html: '<html><body>502 Bad Gateway</body></html>' }, evidence: [] };
        } else {
          observation = spec.run(this.deps.world(), parsed.data as never);
        }
        const body = observation.data as Record<string, unknown> | null;
        const isError = !!body && typeof body === 'object' && 'error' in body;
        if (!isError && (!body || typeof body !== 'object' || !spec.expect.every((k) => k in body))) {
          throw new Error(`malformed response: expected keys ${spec.expect.join(', ')}`);
        }
        breaker.failures = 0;
        if (isError) {
          return { tool: name, args, ok: false, data: body, evidence: [], tainted: [], attempts: attempt, errors, circuitOpen: false };
        }
        const clean = sanitize(observation.data);
        let data = clean.data;
        const json = JSON.stringify(data);
        if (json.length > MAX_RESULT_CHARS) data = { truncated: true, preview: json.slice(0, MAX_RESULT_CHARS) };
        return { tool: name, args, ok: true, data, evidence: observation.evidence, tainted: clean.tainted, attempts: attempt, errors, circuitOpen: false };
      } catch (e) {
        errors.push((e as Error).message);
        breaker.failures += 1;
        if (breaker.failures >= 3) {
          breaker.openUntil = this.now() + 20_000;
          break;
        }
        if (attempt < this.maxAttempts) await this.deps.delay(150 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 100));
      }
    }
    return fail(`${name} failed after ${errors.length} attempt(s): ${errors[errors.length - 1]}`, {
      attempts: errors.length,
      errors,
      circuitOpen: breaker.openUntil > this.now(),
    });
  }
}
