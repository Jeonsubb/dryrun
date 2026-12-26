/**
 * HTTP server: the API the console talks to, a server-sent event stream per
 * session, and the built console itself. One process, one port, one SQLite file.
 */
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { SqliteJournal } from '../runtime/journal.js';
import { providersFromEnv, resolveProviders } from '../runtime/llm/providers.js';
import { LlmRouter } from '../runtime/llm/router.js';
import { offlinePlanner } from '../runtime/offline.js';
import { MODES } from '../runtime/policy.js';
import { ACTIONS, PROPOSABLE } from '../world/actions.js';
import { FAULTS, FAULT_BY_ID } from '../world/faults.js';
import { ALERT_RULES } from '../world/world.js';
import { mountMcp } from './mcp.js';
import { CHAOS_KINDS, CHART_SERIES, SCENARIOS, SessionManager, type Frame, type Session } from './sessions.js';

const env = process.env;
const int = (name: string, fallback: number) => {
  const v = Number(env[name]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
};

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '..', '..');
const dataDir = path.resolve(env.DATA_DIR ?? path.join(projectRoot, 'data'));
const webDir = path.join(projectRoot, 'web', 'dist');
mkdirSync(dataDir, { recursive: true });

const journal = new SqliteJournal(path.join(dataDir, 'dryrun.db'));
journal.purge(Date.now() - 24 * 3600_000);
setInterval(() => journal.purge(Date.now() - 24 * 3600_000), 3600_000).unref();

const { ready: providers, notes } = await resolveProviders(providersFromEnv(env));
for (const n of notes) console.log(`[models] ${n}`);
if (providers.length === 0) console.log('[models] no provider key found: every agent step is answered by the offline rule planner');

const router = new LlmRouter({
  providers,
  offline: offlinePlanner,
  timeoutMs: { fast: int('LLM_TIMEOUT_FAST_S', 20) * 1000, smart: int('LLM_TIMEOUT_SMART_S', 45) * 1000 },
  hedgeMs: int('HEDGE_MS', 0),
  dailyTokenBudget: int('DAILY_TOKEN_BUDGET', 4_000_000),
});

const sessions = new SessionManager(journal, router, {
  maxSessions: int('MAX_SESSIONS', 40),
  sessionIdleMs: int('SESSION_IDLE_MIN', 10) * 60_000,
  maxRunsPerSession: int('MAX_RUNS_PER_SESSION', 25),
  approvalTimeoutMs: int('APPROVAL_TIMEOUT_S', 180) * 1000,
  runCalls: int('RUN_MAX_CALLS', 30),
  runTokens: int('RUN_MAX_TOKENS', 120_000),
});

// --- small fixed-window limiter for session creation -------------------------------
const hits = new Map<string, { n: number; resetAt: number }>();
function allow(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const h = hits.get(key);
  if (!h || h.resetAt < now) {
    hits.set(key, { n: 1, resetAt: now + windowMs });
    if (hits.size > 5000) for (const [k, v] of hits) if (v.resetAt < now) hits.delete(k);
    return true;
  }
  h.n += 1;
  return h.n <= max;
}

const app = new Hono();

app.use('*', async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Frame-Options', 'DENY');
  c.header('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'");
});

app.onError((err, c) => {
  console.error('[http]', err);
  return c.json({ error: 'internal error' }, 500);
});

app.get('/healthz', (c) => c.json({ ok: true, sessions: sessions.size, providers: router.describe().length }));

app.get('/api/meta', (c) =>
  c.json({
    name: 'Dryrun',
    providers: router.describe(),
    offlineOnly: providers.length === 0,
    modes: MODES,
    faults: FAULTS.map((f) => ({ id: f.id, title: f.title, blurb: f.blurb, group: f.group })),
    chaos: CHAOS_KINDS,
    scenarios: SCENARIOS,
    actions: PROPOSABLE.map((name) => ({ name, summary: ACTIONS[name].summary })),
    objectives: ALERT_RULES.map((r) => ({ id: r.id, title: r.title, severity: r.severity, series: r.series, op: r.op, threshold: r.threshold })),
    chartSeries: CHART_SERIES,
    limits: sessions.limits,
  }),
);

app.post('/api/sessions', (c) => {
  const ip = (c.req.header('x-forwarded-for') ?? '').split(',')[0]!.trim() || 'local';
  if (!allow(`new:${ip}`, 12, 60_000)) return c.json({ error: 'too many new sessions from this address, try again in a minute' }, 429);
  const s = sessions.create();
  if (!s) return c.json({ error: 'the demo is at capacity right now, try again in a few minutes' }, 503);
  return c.json({ id: s.id });
});

function withSession(id: string | undefined): Session | null {
  return id ? sessions.get(id) : null;
}
const gone = { error: 'session not found or expired' } as const;

async function body<T>(c: { req: { json: () => Promise<unknown> } }, schema: z.ZodType<T>): Promise<T | null> {
  try {
    const parsed = schema.safeParse(await c.req.json());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

app.get('/api/sessions/:sid/stream', (c) => {
  const s = withSession(c.req.param('sid'));
  if (!s) return c.json(gone, 404);
  c.header('Cache-Control', 'no-cache, no-transform');
  c.header('X-Accel-Buffering', 'no');
  return streamSSE(c, async (stream) => {
    const queue: Frame[] = [];
    let wake: (() => void) | null = null;
    let open = true;
    const push = (f: Frame) => {
      // A slow client loses chart points, never trace events.
      if (queue.length > 300) for (let i = queue.length - 1; i >= 0; i--) if (queue[i]!.kind === 'state') queue.splice(i, 1);
      queue.push(f);
      wake?.();
    };
    stream.onAbort(() => {
      open = false;
      s.listeners.delete(push);
      wake?.();
    });
    push(s.initFrame());
    s.listeners.add(push);
    while (open) {
      while (queue.length > 0 && open) await stream.writeSSE({ data: JSON.stringify(queue.shift()) });
      if (!open) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 15_000);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = null;
    }
  });
});

app.post('/api/sessions/:sid/faults', async (c) => {
  const s = withSession(c.req.param('sid'));
  if (!s) return c.json(gone, 404);
  const b = await body(c, z.object({ id: z.string().max(40) }));
  if (!b || !FAULT_BY_ID[b.id]) return c.json({ error: 'unknown fault' }, 400);
  if (s.world.faults.length >= 6) return c.json({ error: 'six faults are already active; reset the environment first' }, 409);
  s.inject(b.id);
  return c.json({ ok: true });
});

app.post('/api/sessions/:sid/scenario', async (c) => {
  const s = withSession(c.req.param('sid'));
  if (!s) return c.json(gone, 404);
  const b = await body(c, z.object({ id: z.string().max(40) }));
  if (!b || !s.playScenario(b.id)) return c.json({ error: 'unknown scenario' }, 400);
  return c.json({ ok: true });
});

app.post('/api/sessions/:sid/chaos', async (c) => {
  const s = withSession(c.req.param('sid'));
  if (!s) return c.json(gone, 404);
  const b = await body(c, z.object({ kind: z.enum(CHAOS_KINDS.map((k) => k.id) as [string, ...string[]]) }));
  if (!b) return c.json({ error: 'unknown chaos switch' }, 400);
  s.setChaos(b.kind as (typeof CHAOS_KINDS)[number]['id']);
  return c.json({ ok: true });
});

app.post('/api/sessions/:sid/mode', async (c) => {
  const s = withSession(c.req.param('sid'));
  if (!s) return c.json(gone, 404);
  const b = await body(c, z.object({ mode: z.enum(MODES as [string, ...string[]]) }));
  if (!b) return c.json({ error: 'unknown mode' }, 400);
  s.setMode(b.mode as (typeof MODES)[number]);
  return c.json({ ok: true });
});

app.post('/api/sessions/:sid/speed', async (c) => {
  const s = withSession(c.req.param('sid'));
  if (!s) return c.json(gone, 404);
  const b = await body(c, z.object({ speed: z.union([z.literal(1), z.literal(2), z.literal(4), z.literal(8)]) }));
  if (!b) return c.json({ error: 'speed must be 1, 2, 4 or 8' }, 400);
  s.setSpeed(b.speed);
  return c.json({ ok: true });
});

app.post('/api/sessions/:sid/approvals/:aid', async (c) => {
  const s = withSession(c.req.param('sid'));
  if (!s) return c.json(gone, 404);
  const b = await body(c, z.object({ approved: z.boolean() }));
  if (!b) return c.json({ error: 'approved must be true or false' }, 400);
  const ok = s.answer(decodeURIComponent(c.req.param('aid')), b.approved, 'the operator');
  return ok ? c.json({ ok: true }) : c.json({ error: 'this approval is no longer pending' }, 409);
});

app.post('/api/sessions/:sid/respond', (c) => {
  const s = withSession(c.req.param('sid'));
  if (!s) return c.json(gone, 404);
  s.hold = false;
  const run = s.startRun();
  return run ? c.json({ ok: true, runId: run.id }) : c.json({ error: 'a run is already in progress or the session quota is used up' }, 409);
});

app.post('/api/sessions/:sid/reset', (c) => {
  const s = withSession(c.req.param('sid'));
  if (!s) return c.json(gone, 404);
  s.reset();
  return c.json({ ok: true });
});

app.delete('/api/sessions/:sid/runbooks', (c) => {
  const s = withSession(c.req.param('sid'));
  if (!s) return c.json(gone, 404);
  s.forgetRunbooks();
  return c.json({ ok: true });
});

app.get('/api/sessions/:sid/runs/:rid/events', (c) => {
  const s = withSession(c.req.param('sid'));
  if (!s) return c.json(gone, 404);
  const run = journal.getRun(c.req.param('rid'));
  if (!run || run.sessionId !== s.id) return c.json({ error: 'run not found' }, 404);
  const events = journal.read(run.id).filter((e) => e.type !== 'step.start' && e.type !== 'step.done');
  return c.json({ run, events });
});

/** The complete journal of a run, including every recorded step result. */
app.get('/api/sessions/:sid/runs/:rid/trace', (c) => {
  const s = withSession(c.req.param('sid'));
  if (!s) return c.json(gone, 404);
  const run = journal.getRun(c.req.param('rid'));
  if (!run || run.sessionId !== s.id) return c.json({ error: 'run not found' }, 404);
  c.header('Content-Disposition', `attachment; filename="dryrun-trace-${run.id}.json"`);
  return c.json({ run, events: journal.read(run.id) });
});

app.all('/api/*', (c) => c.json({ error: 'not found' }, 404));

mountMcp(app, sessions, { allowNew: (ip) => allow(`new:${ip}`, 12, 60_000) });

if (existsSync(path.join(webDir, 'index.html'))) {
  const root = path.relative(process.cwd(), webDir) || '.';
  app.use('/assets/*', serveStatic({ root, onFound: (_p, c) => c.header('Cache-Control', 'public, max-age=31536000, immutable') }));
  app.use('*', serveStatic({ root }));
  app.get('*', serveStatic({ root, path: 'index.html' }));
} else {
  app.get('*', (c) => c.text('The console has not been built yet. Run "npm run build" (or "npm run dev:web" during development).', 503));
}

const port = int('PORT', 8787);
const server = serve({ fetch: app.fetch, port, hostname: env.HOST ?? '0.0.0.0' }, (info) => {
  console.log(`Dryrun listening on http://localhost:${info.port}`);
});

function shutdown(): void {
  sessions.closeAll();
  server.close(() => {
    journal.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
