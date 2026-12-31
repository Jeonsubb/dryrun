import { useCallback, useEffect, useReducer, useRef } from 'react';
import { transport } from './transport';
import type { Approval, EnvState, Event, Meta, Run, Runbook } from './types';

export interface Mark {
  t: number;
  kind: 'fault' | 'change' | 'crash';
  label: string;
}

export interface State {
  conn: 'connecting' | 'live' | 'lost' | 'full';
  meta: Meta | null;
  sid: string | null;
  env: EnvState | null;
  hist: Record<string, number[]>;
  stride: number;
  historyPoints: number;
  runs: Run[];
  events: Record<string, Event[]>;
  viewRun: string | null;
  /** Something was broken just now, and its alert has not fired yet. */
  starting: boolean;
  approval: Approval | null;
  runbooks: Runbook[];
  marks: Mark[];
  notice: string | null;
  /** The situations this visitor has started, in order. */
  played: string[];
}

const initial: State = {
  conn: 'connecting',
  meta: null,
  sid: null,
  env: null,
  hist: {},
  stride: 2,
  historyPoints: 150,
  runs: [],
  events: {},
  viewRun: null,
  starting: false,
  approval: null,
  runbooks: [],
  marks: [],
  notice: null,
  played: [],
};

type Msg =
  | { type: 'meta'; meta: Meta }
  | { type: 'session'; sid: string }
  | { type: 'conn'; conn: State['conn'] }
  | { type: 'frame'; frame: Record<string, any> }
  | { type: 'view'; run: string }
  | { type: 'loaded'; run: string; events: Event[] }
  | { type: 'notice'; text: string | null }
  | { type: 'played'; id: string }
  | { type: 'starting'; clean: boolean }
  | { type: 'notStarted' };

/** Every situation starts the clock again, so what lies ahead of it belongs to the one before. */
function addMarks(marks: Mark[], extra: Mark[], now: number): Mark[] {
  const out = marks.filter((m) => m.t > now - 320 && m.t <= now);
  for (const m of extra) if (m.t <= now && !out.some((x) => x.kind === m.kind && x.label === m.label && Math.abs(x.t - m.t) <= 2)) out.push(m);
  return out;
}

function marksOf(ev: Event): Mark[] {
  if (ev.type === 'action' && ev.data.ok && (ev.data.kind === 'apply' || ev.data.kind === 'undo')) return [{ t: ev.vt, kind: 'change', label: String(ev.data.action) }];
  if (ev.type === 'runtime' && ev.data.kind === 'crashed') return [{ t: ev.vt, kind: 'crash', label: 'agent runtime died' }];
  return [];
}

function envMarks(env: EnvState): Mark[] {
  return env.injected.map((f) => ({ t: env.t - f.agoS, kind: 'fault', label: f.title }));
}

function reduce(s: State, m: Msg): State {
  switch (m.type) {
    case 'meta':
      return { ...s, meta: m.meta };
    case 'session':
      return { ...initial, meta: s.meta, sid: m.sid, conn: 'connecting' };
    case 'conn':
      return { ...s, conn: m.conn };
    case 'view':
      return { ...s, viewRun: m.run };
    case 'loaded':
      return { ...s, events: { ...s.events, [m.run]: m.events } };
    case 'notice':
      return { ...s, notice: m.text };
    case 'played':
      return { ...s, played: [...s.played, m.id] };
    case 'starting': {
      // The result of the last incident would look like the result of this one. A second fault during an incident belongs to that incident.
      const last = s.runs[s.runs.length - 1];
      if (!m.clean && last && !last.outcome && !last.error) return s;
      return { ...s, viewRun: null, starting: true };
    }
    case 'notStarted':
      return { ...s, starting: false, viewRun: s.viewRun ?? s.runs[s.runs.length - 1]?.id ?? null };
    case 'frame':
      return frame(s, m.frame);
  }
}

function frame(s: State, f: Record<string, any>): State {
  switch (f.kind) {
    case 'init': {
      const i = f.init;
      const env = i.state as EnvState;
      const runs = i.runs as Run[];
      const latest = runs[runs.length - 1];
      const events = i.events as Event[];
      // The clock only goes back when the store was set up again. After a lost connection it has gone on.
      const again = s.env !== null && env.t < s.env.t;
      return {
        ...s,
        conn: 'live',
        env,
        hist: i.history,
        stride: i.stride,
        historyPoints: i.historyPoints,
        runs,
        events: latest ? { ...s.events, [latest.id]: events } : s.events,
        viewRun: again ? null : (latest?.id ?? null),
        approval: i.approval,
        runbooks: i.runbooks,
        marks: addMarks([], [...envMarks(env), ...events.flatMap(marksOf)], env.t),
      };
    }
    case 'state': {
      const env = f.state as EnvState;
      const hist: Record<string, number[]> = {};
      for (const k of Object.keys(env.point)) hist[k] = [...(s.hist[k] ?? []), env.point[k]!].slice(-s.historyPoints);
      return { ...s, conn: 'live', env, hist, marks: addMarks(s.marks, envMarks(env), env.t) };
    }
    case 'event': {
      const ev = f.ev as Event;
      const list = s.events[ev.runId] ?? [];
      if (list.length > 0 && list[list.length - 1]!.seq >= ev.seq) return s;
      return { ...s, events: { ...s.events, [ev.runId]: [...list, ev] }, marks: addMarks(s.marks, marksOf(ev), ev.vt) };
    }
    case 'run': {
      const run = f.run as Run;
      const known = s.runs.some((r) => r.id === run.id);
      return {
        ...s,
        runs: known ? s.runs.map((r) => (r.id === run.id ? run : r)) : [...s.runs, run],
        viewRun: known ? s.viewRun : run.id,
        starting: known && s.starting,
        events: known ? s.events : { ...s.events, [run.id]: s.events[run.id] ?? [] },
      };
    }
    case 'approval':
      return { ...s, approval: f.approval };
    case 'runbooks':
      return { ...s, runbooks: f.runbooks };
    case 'notice':
      return { ...s, notice: f.text };
    default:
      return s;
  }
}

const KEY = 'dryrun.session';

const { send } = transport;

export function useDryrun() {
  const [state, dispatch] = useReducer(reduce, initial);
  const close = useRef<() => void>(() => {});
  const sid = useRef<string | null>(null);
  const alive = useRef(true);

  const connect = useCallback(async () => {
    close.current();
    // A link with ?session= opens the storefront somebody else (an agent over MCP) is working in.
    const shared = new URLSearchParams(window.location.search).get('session');
    if (shared) {
      sessionStorage.setItem(KEY, shared);
      window.history.replaceState(null, '', window.location.pathname);
    }
    let id = transport.keepsSessions ? sessionStorage.getItem(KEY) : null;
    if (!id) {
      const res = await send('POST', '/api/sessions').catch(() => ({ status: 0, data: null }));
      if (!alive.current) return;
      if (res.status !== 200) {
        dispatch({ type: 'conn', conn: res.status === 503 ? 'full' : 'lost' });
        window.setTimeout(() => alive.current && void connect(), 5000);
        return;
      }
      id = String(res.data.id);
      sessionStorage.setItem(KEY, id);
    }
    sid.current = id;
    dispatch({ type: 'session', sid: id });
    const mine = transport.open(`/api/sessions/${id}/stream`, {
      onData: (text) => dispatch({ type: 'frame', frame: JSON.parse(text) }),
      onLost: (refused) => {
        if (!alive.current || close.current !== mine) return;
        dispatch({ type: 'conn', conn: 'lost' });
        // The session has expired. A new one starts right away.
        if (refused) {
          sessionStorage.removeItem(KEY);
          window.setTimeout(() => alive.current && void connect(), 300);
        }
      },
    });
    close.current = mine;
  }, []);

  const loadMeta = useCallback(async () => {
    const r = await send('GET', '/api/meta');
    if (r.status === 200) dispatch({ type: 'meta', meta: r.data });
  }, []);

  useEffect(() => {
    alive.current = true;
    void loadMeta();
    void connect();
    return () => {
      alive.current = false;
      close.current();
    };
  }, [connect, loadMeta]);

  const post = useCallback(async (path: string, body?: unknown, method = 'POST') => {
    const res = await send(method, `/api/sessions/${sid.current}${path}`, body ?? {}).catch(() => ({ status: 0, data: { error: 'the server did not answer' } }));
    if (res.status !== 200) dispatch({ type: 'notice', text: res.data?.error ?? `request failed (${res.status})` });
    return res.status === 200;
  }, []);

  /** Starts one of the situations under "Start here". */
  const playScenario = useCallback(
    async (id: string) => {
      dispatch({ type: 'starting', clean: true });
      dispatch((await post('/scenario', { id })) ? { type: 'played', id } : { type: 'notStarted' });
    },
    [post],
  );

  /** Breaks one thing, on top of whatever is going on. */
  const breakOne = useCallback(
    async (id: string) => {
      dispatch({ type: 'starting', clean: false });
      if (!(await post('/faults', { id }))) dispatch({ type: 'notStarted' });
    },
    [post],
  );

  const view = useCallback(async (run: string, loaded: boolean) => {
    dispatch({ type: 'view', run });
    if (loaded) return;
    const res = await send('GET', `/api/sessions/${sid.current}/runs/${run}/events`);
    if (res.status === 200) dispatch({ type: 'loaded', run, events: res.data.events });
  }, []);

  const dismiss = useCallback(() => dispatch({ type: 'notice', text: null }), []);

  /** Connects a live model in this tab, or goes back to the recorded answers. Returns what went wrong, if anything. */
  const useModel = useCallback(
    async (settings: Record<string, string> | null): Promise<string | null> => {
      const res = await send(settings ? 'POST' : 'DELETE', '/api/model', settings ?? undefined).catch(() => ({ status: 0, data: null }));
      await loadMeta();
      return res.status === 200 ? null : (res.data?.error ?? 'the provider did not answer');
    },
    [loadMeta],
  );

  return { state, post, playScenario, breakOne, view, dismiss, useModel };
}

export type Api = ReturnType<typeof useDryrun>;
