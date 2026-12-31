/**
 * The API the console talks to, a server-sent event stream per session, and the MCP
 * endpoint. It is a plain request-in, response-out function and knows nothing about
 * where it runs: index.ts puts it behind a port, web/src/host.ts runs it in a browser.
 */
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import type { JournalStore } from '../runtime/journal.js';
import type { LlmRouter } from '../runtime/llm/router.js';
import { MODES, PARTS } from '../runtime/policy.js';
import { checkRecord, forge, whatIf } from '../runtime/record.js';
import { ACTIONS, PROPOSABLE } from '../world/actions.js';
import { FAULTS, FAULT_BY_ID } from '../world/faults.js';
import { ALERT_RULES } from '../world/world.js';
import { mountMcp } from './mcp.js';
import { CHAOS_KINDS, CHART_SERIES, SCENARIOS, visible, type Frame, type Session, type SessionManager } from './sessions.js';

export interface AppParts {
  journal: JournalStore;
  router: LlmRouter;
  sessions: SessionManager;
  /** Facts about this installation that the console needs. */
  about?: Record<string, unknown>;
  /** Routes that only this installation has. */
  extend?: (app: Hono) => void;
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

export function createApp({ journal, router, sessions, about, extend }: AppParts): Hono {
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
      offlineOnly: router.providers.length === 0,
      recording: router.recording,
      ...about,
      modes: MODES,
      parts: PARTS,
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

  app.post('/api/sessions/:sid/ask', async (c) => {
    const s = withSession(c.req.param('sid'));
    if (!s) return c.json(gone, 404);
    const b = await body(c, z.object({ parts: z.array(z.enum(PARTS)).max(PARTS.length) }));
    if (!b) return c.json({ error: 'unknown part of the store' }, 400);
    s.ask = [...new Set(b.parts)];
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
    const events = journal.read(run.id).filter(visible);
    return c.json({ run, events });
  });

  /** The record of an incident: its complete journal, with every step result and the store as it was at each rehearsal. */
  app.get('/api/sessions/:sid/runs/:rid/trace', (c) => {
    const s = withSession(c.req.param('sid'));
    if (!s) return c.json(gone, 404);
    const run = journal.getRun(c.req.param('rid'));
    if (!run || run.sessionId !== s.id) return c.json({ error: 'run not found' }, 404);
    c.header('Content-Disposition', `attachment; filename="dryrun-record-${run.id}.json"`);
    return c.json({ run, events: journal.read(run.id) });
  });

  /** Checks that record: seals, rehearsals, permissions. With ?forged=1 it is given a forged copy to find. */
  app.get('/api/sessions/:sid/runs/:rid/check', (c) => {
    const s = withSession(c.req.param('sid'));
    if (!s) return c.json(gone, 404);
    const run = journal.getRun(c.req.param('rid'));
    if (!run || run.sessionId !== s.id) return c.json({ error: 'run not found' }, 404);
    if (!allow(`check:${s.id}`, 20, 60_000)) return c.json({ error: 'too many checks, try again in a minute' }, 429);
    const record = { run, events: journal.read(run.id) };
    return c.json(checkRecord(c.req.query('forged') ? forge(record) : record));
  });

  /** Tries a plan of the visitor on the store as it was at one of the rehearsals. Nothing in production changes. */
  app.post('/api/sessions/:sid/runs/:rid/what-if', async (c) => {
    const s = withSession(c.req.param('sid'));
    if (!s) return c.json(gone, 404);
    const run = journal.getRun(c.req.param('rid'));
    if (!run || run.sessionId !== s.id) return c.json({ error: 'run not found' }, 404);
    const action = z.object({ name: z.string().max(40), args: z.record(z.union([z.string().max(60), z.number(), z.boolean()])) });
    const b = await body(c, z.object({ key: z.string().max(80), actions: z.array(action).min(1).max(3) }));
    if (!b) return c.json({ error: 'expected the key of a rehearsal and one to three actions' }, 400);
    if (!allow(`what-if:${s.id}`, 40, 60_000)) return c.json({ error: 'too many tries, wait a minute' }, 429);
    const branch = whatIf(journal.read(run.id), b.key, b.actions);
    return branch ? c.json({ branch }) : c.json({ error: 'the store at that rehearsal is not in the record' }, 404);
  });

  extend?.(app);
  app.all('/api/*', (c) => c.json({ error: 'not found' }, 404));

  mountMcp(app, sessions, { allowNew: (ip) => allow(`new:${ip}`, 12, 60_000) });
  return app;
}
