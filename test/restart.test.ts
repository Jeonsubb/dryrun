/**
 * The whole server dies, not only the agents in it. What is left is the file on disk. It is copied
 * here at many moments of an incident, just as `kill -9` would leave it, and from every copy a new
 * session has to finish the incident.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import type { JournalEvent } from '../src/runtime/journal.js';
import { recordedProvider, type Recording } from '../src/runtime/llm/recorded.js';
import { LlmRouter } from '../src/runtime/llm/router.js';
import { offlinePlanner } from '../src/runtime/offline.js';
import { checkRecord } from '../src/runtime/record.js';
import { Session, type SavedSession } from '../src/server/sessions.js';
import { SqliteJournal } from '../src/server/sqlite-journal.js';
import { pagingAlerts } from '../src/world/world.js';

const LIMITS = { maxSessions: 4, sessionIdleMs: 60_000, maxRunsPerSession: 25, approvalTimeoutMs: 60_000, runCalls: 40, runTokens: 200_000 };
const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const recording = JSON.parse(readFileSync(path.join(project, 'recorded', 'answers.json'), 'utf8')) as Recording;
const root = mkdtempSync(path.join(tmpdir(), 'dryrun-restart-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const router = () => new LlmRouter({ providers: [recordedProvider(recording)], offline: offlinePlanner, timeoutMs: { fast: 3600_000, smart: 3600_000 } });

/** Copies its own file after every n-th write. */
class Filmed extends SqliteJournal {
  readonly cuts: string[] = [];
  private writes = 0;
  constructor(private readonly dir: string, private readonly n: number) {
    mkdirSync(dir, { recursive: true });
    super(path.join(dir, 'dryrun.db'));
  }
  private wrote(): void {
    this.writes += 1;
    if (this.writes % this.n !== 0) return;
    const to = `${this.dir}-${this.writes}`;
    cpSync(this.dir, to, { recursive: true });
    this.cuts.push(to);
  }
  override append(runId: string, type: string, data: unknown, vt: number): JournalEvent {
    const ev = super.append(runId, type, data, vt);
    this.wrote();
    return ev;
  }
  override saveSession(id: string, atMs: number, active: boolean, state: unknown): void {
    super.saveSession(id, atMs, active, state);
    this.wrote();
  }
}

/** Ticks until the incident is over and the store has been quiet for a while. Says yes to whatever is asked. */
async function finish(s: Session): Promise<void> {
  s.listeners.add(() => {});
  let quiet = 0;
  for (let i = 0; i < 3000 && quiet < 60; i++) {
    for (let k = 0; k < 6; k++) await new Promise((r) => setImmediate(r));
    if (s.pending) {
      s.answer(s.pending.id, true, 'the operator');
      continue;
    }
    s.tick();
    quiet = s.runs.length > 0 && !s.active && pagingAlerts(s.world).length === 0 ? quiet + 1 : 0;
  }
}
/** What the agents changed in production, in order. */
const changes = (s: Session) => s.world.changes.filter((c) => c.actor === 'dryrun').map((c) => c.detail);

describe('the server dies in the middle of an incident', () => {
  it.each([
    ['mask', 9],
    ['wrong', 17],
  ])('%s: from every copy of the file the incident is finished', async (id, n) => {
    const film = new Filmed(path.join(root, id), n);
    const whole = new Session(film, router(), LIMITS, { manual: true });
    whole.playScenario(id);
    await finish(whole);
    expect(whole.runs.map((r) => r.status)).toEqual(['resolved']);
    const made = changes(whole);
    expect(film.cuts.length).toBeGreaterThan(10);

    let resumed = 0;
    for (const dir of film.cuts) {
      const journal = new SqliteJournal(path.join(dir, 'dryrun.db'));
      const saved = journal.loadSession(whole.id) as SavedSession;
      const s = new Session(journal, router(), LIMITS, { manual: true, saved });
      if (saved.active) resumed += 1;
      await finish(s);
      const run = s.runs[s.runs.length - 1]!;
      expect(s.runs).toHaveLength(1);
      expect(run.status).toBe('resolved');
      // Nothing was changed twice, and nothing was lost.
      expect(changes(s)).toEqual(made);
      expect(checkRecord({ run: journal.getRun(run.id)!, events: journal.read(run.id) })).toMatchObject({ ok: true });
      s.close();
      journal.close();
    }
    expect(resumed).toBeGreaterThan(8);
  }, 60_000);
});

/** The same with a real process, a real port and a real signal. */
describe('kill -9', () => {
  const children: ChildProcess[] = [];
  afterAll(() => children.forEach((c) => c.kill('SIGKILL')));
  const port = 21_000 + (process.pid % 20_000);
  const url = `http://127.0.0.1:${port}`;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ask = async (at: string, body?: unknown): Promise<any> => (await fetch(url + at, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
  const until = async <T>(what: () => Promise<T | null | undefined | false>, forMs = 30_000): Promise<T> => {
    for (const end = Date.now() + forMs; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
      const got = await what().catch(() => null);
      if (got) return got;
    }
    throw new Error('waited too long');
  };
  const start = async (): Promise<ChildProcess> => {
    const child = spawn(process.execPath, ['--import', 'tsx', path.join('src', 'server', 'index.ts')], {
      cwd: project,
      // Without a model key the answers are the recorded ones.
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_API_KEY$|^LLM_/.test(k))), PORT: String(port), HOST: '127.0.0.1', DATA_DIR: path.join(root, 'process') },
      stdio: 'ignore',
    });
    children.push(child);
    await until(async () => (await ask('/healthz')).ok);
    return child;
  };

  it('a new process goes on with the incident, without a visitor asking for it', async () => {
    const first = await start();
    const { id } = await ask('/api/sessions', {});
    const stream = (await fetch(`${url}/api/sessions/${id}/stream`)).body!.pipeThrough(new TextDecoderStream()).getReader();
    await ask(`/api/sessions/${id}/speed`, { speed: 8 });
    await ask(`/api/sessions/${id}/scenario`, { id: 'mask' });
    // Wait until a plan was rehearsed, and pull the plug.
    let seen = '';
    while (!/"type":"rehearsal"/.test(seen)) seen += (await stream.read()).value ?? '';
    const run = /"runId":"(inc_[0-9a-f]+)"/.exec(seen)![1]!;
    const gone = new Promise((r) => first.once('exit', r));
    first.kill('SIGKILL');
    await gone;
    await stream.cancel().catch(() => {});

    await start();
    const done = await until(async () => {
      const r = await ask(`/api/sessions/${id}/runs/${run}/events`);
      return r.run.status === 'resolved' && r;
    }, 45_000);
    const runtime = done.events.filter((e: JournalEvent) => e.type === 'runtime').map((e: JournalEvent) => (e.data as { kind: string }).kind);
    expect(runtime).toEqual(['crashed', 'resumed']);
    expect(done.events.filter((e: JournalEvent) => e.type === 'action')).toHaveLength(1);
    expect(await ask(`/api/sessions/${id}/runs/${run}/check`)).toMatchObject({ ok: true });
  }, 90_000);
});
