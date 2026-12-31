/**
 * Dryrun as a Node process: one port, one SQLite file, and the built console.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { providersFromEnv, resolveProviders } from '../runtime/llm/providers.js';
import { recordedProvider, type Recording } from '../runtime/llm/recorded.js';
import { LlmRouter } from '../runtime/llm/router.js';
import { offlinePlanner } from '../runtime/offline.js';
import { every } from '../runtime/timers.js';
import { createApp } from './app.js';
import { SessionManager } from './sessions.js';
import { SqliteJournal } from './sqlite-journal.js';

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
const DAY_MS = 24 * 3600_000;
journal.purge(Date.now() - DAY_MS);
every(3600_000, () => journal.purge(Date.now() - DAY_MS));

const { ready: providers, notes } = await resolveProviders(providersFromEnv(env));
for (const n of notes) console.log(`[models] ${n}`);
if (providers.length === 0) {
  const recording = JSON.parse(readFileSync(path.join(projectRoot, 'recorded', 'answers.json'), 'utf8')) as Recording;
  providers.push(recordedProvider(recording));
  console.log(`[models] no provider key found: the situations under "Start here" play back recorded answers of ${recording.model}, the offline rule planner does the rest`);
}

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

const resumed = sessions.goOn();
if (resumed > 0) console.log(`${resumed} incident${resumed === 1 ? ' was' : 's were'} going on when the last process ended. Going on from the journal.`);

const app = createApp({ journal, router, sessions });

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
