/**
 * How the console reaches Dryrun: over HTTP when there is a server, or through messages
 * to a worker in this tab when there is none. The build decides (vite.config.ts), the
 * rest of the console does not know the difference.
 */
export type ToHost = { kind: 'request'; id: number; method: string; path: string; body?: unknown; stream?: boolean } | { kind: 'close'; id: number };
export type FromHost = { kind: 'response'; id: number; status: number; text: string } | { kind: 'data'; id: number; text: string } | { kind: 'end'; id: number };

export interface Answer {
  status: number;
  // Payloads differ per route; the callers narrow what they read.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
}

export interface Stream {
  onData: (text: string) => void;
  /** `refused`: the server does not know the session any more, connecting again will not help. */
  onLost: (refused: boolean) => void;
}

interface Transport {
  /** Whether a session survives a reload of the page. */
  keepsSessions: boolean;
  send(method: string, path: string, body?: unknown): Promise<Answer>;
  /** Returns how to close it. */
  open(path: string, stream: Stream): () => void;
}

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const http: Transport = {
  keepsSessions: true,
  async send(method, path, body) {
    const res = await fetch(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: parse(await res.text()) };
  },
  open(path, stream) {
    const es = new EventSource(path);
    es.onmessage = (m) => stream.onData(m.data);
    // CLOSED means the server refused. Anything else reconnects by itself.
    es.onerror = () => stream.onLost(es.readyState === EventSource.CLOSED);
    return () => es.close();
  },
};

function inTab(): Transport {
  const worker = new Worker(new URL('./host.ts', import.meta.url), { type: 'module' });
  const answers = new Map<number, (m: Extract<FromHost, { kind: 'response' }>) => void>();
  const streams = new Map<number, Stream>();
  let last = 0;
  const post = (m: ToHost) => worker.postMessage(m);
  worker.onmessage = (e: MessageEvent<FromHost>) => {
    const m = e.data;
    if (m.kind === 'response') {
      answers.get(m.id)?.(m);
      answers.delete(m.id);
    } else if (m.kind === 'data') streams.get(m.id)?.onData(m.text);
    else streams.get(m.id)?.onLost(true);
  };
  return {
    keepsSessions: false,
    send: (method, path, body) =>
      new Promise((done) => {
        const id = ++last;
        answers.set(id, (m) => done({ status: m.status, data: parse(m.text) }));
        post({ kind: 'request', id, method, path, body });
      }),
    open(path, stream) {
      const id = ++last;
      streams.set(id, stream);
      answers.set(id, (m) => m.status !== 200 && stream.onLost(true));
      post({ kind: 'request', id, method: 'GET', path, stream: true });
      return () => {
        streams.delete(id);
        post({ kind: 'close', id });
      };
    },
  };
}

export const transport: Transport = import.meta.env.VITE_IN_TAB ? inTab() : http;

/** Saves what a route returns as a file. */
export async function download(path: string, name: string): Promise<void> {
  const { status, data } = await transport.send('GET', path);
  if (status !== 200) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  a.download = name;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}
