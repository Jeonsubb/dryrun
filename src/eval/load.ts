/**
 * How many visitors does one process carry? Every visitor starts an incident at the same moment.
 * While the incidents run, somebody clicks in every store, and each click is timed.
 *
 *   npm start                                    # without a model key it plays the recorded answers
 *   npm run eval:load -- --visitors 20           # in a second terminal
 */
import type { Frame } from '../server/sessions.js';

const args = process.argv.slice(2);
const flag = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? fallback : args[i + 1]!;
};
const url = flag('url', 'http://localhost:8787').replace(/\/$/, '');
const visitors = Number(flag('visitors', '20'));
const { scenarios } = (await (await fetch(`${url}/api/meta`)).json()) as { scenarios: { id: string }[] };

const clicks: number[] = [];
async function click(path: string, body: unknown): Promise<void> {
  const t = performance.now();
  const res = await fetch(`${url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  await res.text();
  clicks.push(performance.now() - t);
}

/** One visitor: opens a store, breaks it, approves what is asked, and leaves when the incident is over. */
async function visit(i: number): Promise<string> {
  // The server allows twelve new stores per minute and address, so every visitor has an address of its own.
  const res = await fetch(`${url}/api/sessions`, { method: 'POST', headers: { 'x-forwarded-for': `10.0.0.${i + 1}` } });
  if (!res.ok) throw new Error(`visitor ${i + 1}: ${res.status} ${await res.text()}`);
  const store = `/api/sessions/${((await res.json()) as { id: string }).id}`;
  const stream = await fetch(`${url}${store}/stream`);
  const timer = setInterval(() => void click(`${store}/speed`, { speed: 4 }), 700);
  try {
    await click(`${store}/scenario`, { id: scenarios[i % scenarios.length]!.id });
    let rest = '';
    for await (const chunk of stream.body!.pipeThrough(new TextDecoderStream())) {
      const parts = (rest + chunk).split('\n\n');
      rest = parts.pop()!;
      for (const part of parts) {
        const data = part.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('');
        if (!data) continue;
        const frame = JSON.parse(data) as Frame;
        if (frame.kind === 'approval' && frame.approval) await click(`${store}/approvals/${encodeURIComponent(frame.approval.id)}`, { approved: true });
        if (frame.kind === 'run' && frame.run.outcome) return frame.run.outcome.status;
      }
    }
    return 'the stream ended';
  } finally {
    clearInterval(timer);
  }
}

const t0 = performance.now();
const ends = await Promise.all(Array.from({ length: visitors }, (_, i) => visit(i)));
const sorted = clicks.sort((a, b) => a - b);
const at = (p: number): string => `${Math.ceil(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!)} ms`;
console.log(`${visitors} visitors at once, ${ends.filter((e) => e === 'resolved').length} incidents resolved, ${Math.round((performance.now() - t0) / 1000)} s`);
console.log(`${sorted.length} clicks: half within ${at(0.5)}, 99 of 100 within ${at(0.99)}, the slowest ${at(1)}`);
