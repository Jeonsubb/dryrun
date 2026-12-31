/**
 * Dryrun without a server: the same app that runs behind a port in Node runs here in a
 * worker of the browser tab. The page sends it requests as messages and gets responses
 * back the same way (transport.ts).
 *
 * Nothing leaves the tab, except for the calls to a model that the visitor connects
 * with a key of their own. The key stays in the memory of this worker. A model can also
 * run right here (gpu.ts), and then nothing leaves at all.
 */
import { z } from 'zod';
import { createApp } from '../../src/server/app';
import { SessionManager } from '../../src/server/sessions';
import { MemoryJournal } from '../../src/runtime/journal';
import { providersFromEnv, resolveProviders } from '../../src/runtime/llm/providers';
import { recordedProvider, type Recording } from '../../src/runtime/llm/recorded';
import { LlmRouter } from '../../src/runtime/llm/router';
import { offlinePlanner } from '../../src/runtime/offline';
import recording from '../../recorded/answers.json';
import { modelInTab, stopModel } from './gpu';
import type { FromHost, ToHost } from './transport';

const recorded = recordedProvider(recording as Recording);
const journal = new MemoryJournal();
const router = new LlmRouter({ providers: [recorded], offline: offlinePlanner, timeoutMs: { fast: 60_000, smart: 120_000 } });
const sessions = new SessionManager(journal, router, {
  maxSessions: 2,
  sessionIdleMs: 24 * 3600_000,
  maxRunsPerSession: 1000,
  approvalTimeoutMs: 180_000,
  runCalls: 40,
  runTokens: 200_000,
});

/** How far the model for this tab has come, while it loads. */
let loading = '';

const app = createApp({
  journal,
  router,
  sessions,
  about: { inBrowser: true },
  extend(api) {
    /** Connects a live model for this tab. The names are the ones .env.example uses. */
    api.post('/api/model', async (c) => {
      const env = z.record(z.string().max(400)).safeParse(await c.req.json().catch(() => null));
      if (!env.success) return c.json({ error: 'expected settings as text' }, 400);
      if (env.data.MODEL_IN_TAB) {
        try {
          router.use([await modelInTab(env.data.MODEL_IN_TAB, (text) => (loading = text))]);
          return c.json({ ok: true });
        } catch (e) {
          await stopModel();
          router.use([recorded]);
          return c.json({ error: `The model did not start: ${(e as Error).message ?? e}` }, 400);
        } finally {
          loading = '';
        }
      }
      const setups = providersFromEnv(env.data);
      if (setups.length === 0) return c.json({ error: 'a key is missing' }, 400);
      const { ready, notes } = await resolveProviders(setups);
      if (ready.length === 0) return c.json({ error: notes.join('; ') || 'the provider did not answer' }, 400);
      router.use(ready);
      await stopModel();
      return c.json({ ok: true, notes });
    });
    api.get('/api/model/loading', (c) => c.json({ text: loading }));
    api.delete('/api/model', async (c) => {
      router.use([recorded]);
      await stopModel();
      return c.json({ ok: true });
    });
  },
});

const post = (m: FromHost) => (self as unknown as { postMessage: (m: FromHost) => void }).postMessage(m);
const streams = new Map<number, AbortController>();

self.onmessage = async (e: MessageEvent<ToHost>) => {
  const m = e.data;
  if (m.kind === 'close') {
    streams.get(m.id)?.abort();
    streams.delete(m.id);
    return;
  }
  const res = await app.request(m.path, { method: m.method, headers: { 'content-type': 'application/json' }, body: m.body === undefined ? undefined : JSON.stringify(m.body) });
  if (!m.stream || !res.ok || !res.body) {
    post({ kind: 'response', id: m.id, status: res.status, text: await res.text() });
    return;
  }
  // A server-sent event stream: pass on what stands after "data: ".
  const stop = new AbortController();
  streams.set(m.id, stop);
  post({ kind: 'response', id: m.id, status: res.status, text: '' });
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  stop.signal.addEventListener('abort', () => void reader.cancel());
  let rest = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const parts = (rest + value).split('\n\n');
    rest = parts.pop()!;
    for (const p of parts) post({ kind: 'data', id: m.id, text: p.replace(/^data: ?/gm, '') });
  }
  if (streams.delete(m.id)) post({ kind: 'end', id: m.id });
};
