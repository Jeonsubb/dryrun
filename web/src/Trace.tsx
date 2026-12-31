import { useState } from 'react';
import { ms, secs } from './format';
import { download } from './transport';
import type { Event, Run } from './types';

type Kind = 'model' | 'tool' | 'guard' | 'other';

function kindOf(e: Event): Kind | null {
  if (e.type === 'llm.call') return 'model';
  if (e.type === 'tool.call') return 'tool';
  if (e.type === 'guardrail' || e.type === 'runtime') return 'guard';
  if (e.type === 'llm.start' || e.type === 'run.start') return null;
  return 'other';
}

function line(e: Event): { who: string; what: string; right: string; bad: boolean } {
  const d = e.data;
  switch (e.type) {
    case 'llm.call': {
      const failed = (d.attempts as { ok: boolean }[]).filter((a) => !a.ok).length;
      const extra = [d.recorded ? 'recorded' : '', d.repair ? 'asked to repair its answer' : '', failed ? `${failed} failed attempt${failed > 1 ? 's' : ''} first` : ''].filter(Boolean).join(', ');
      return {
        who: d.agent,
        what: `${d.offline ? 'rule planner' : d.model} answered "${d.task}"${extra ? ` (${extra})` : ''}`,
        right: d.offline ? '' : `${d.recorded ? 'took ' : ''}${ms(d.latencyMs)}, ${d.inputTokens} in, ${d.outputTokens} out`,
        bad: failed > 0,
      };
    }
    case 'tool.call': {
      const args = Object.keys(d.args ?? {}).length ? JSON.stringify(d.args) : '';
      return { who: d.agent, what: `${d.tool} ${args}${d.cached ? ' (cached)' : ''}`, right: d.ok ? (d.attempts > 1 ? `${d.attempts} attempts` : '') : 'failed', bad: !d.ok || d.attempts > 1 };
    }
    case 'guardrail':
      return { who: 'guardrail', what: d.detail.replace('The chaos panel', 'This test'), right: d.kind.replaceAll('_', ' '), bad: true };
    case 'runtime':
      return { who: 'runtime', what: d.detail, right: d.kind, bad: d.kind === 'crashed' };
    case 'rehearsal':
      return { who: 'rehearsal', what: `${d.rehearsals} forks of production`, right: ms(d.wallMs), bad: false };
    case 'action':
      return { who: 'production', what: `${d.kind}: ${d.action}`, right: d.idempotencyKey ?? '', bad: d.ok === false };
    case 'phase':
      return { who: d.phase, what: d.title, right: '', bad: false };
    case 'approval':
      return { who: 'approval', what: `${d.state}: ${d.plan}`, right: d.by ?? '', bad: false };
    default:
      return { who: e.type, what: d.title ?? d.status ?? d.error ?? '', right: '', bad: e.type === 'run.failed' };
  }
}

function Detail({ e }: { e: Event }) {
  const d = e.data;
  if (e.type === 'llm.call')
    return (
      <div className="detail">
        {!d.recorded && d.attempts.length > 0 && (
          <>
            <h4>Attempts</h4>
            <ul>
              {d.attempts.map((a: any, i: number) => (
                <li key={i} className={a.ok ? '' : 'bad'}>
                  {a.provider} {a.model}: {a.ok ? 'answered' : a.error} {a.status ? `(${a.status})` : ''} after {ms(a.latencyMs)}
                  {a.waitedMs ? `, waited ${ms(a.waitedMs)} before it` : ''}
                </li>
              ))}
            </ul>
          </>
        )}
        <h4>Answer</h4>
        <pre>{pretty(d.response)}</pre>
        <h4>Prompt</h4>
        <pre>{d.prompt}</pre>
        <h4>System prompt</h4>
        <pre>{d.system}</pre>
      </div>
    );
  if (e.type === 'tool.call')
    return (
      <div className="detail">
        {d.errors?.length > 0 && (
          <ul>
            {d.errors.map((x: string, i: number) => (
              <li key={i} className="bad">
                {x}
              </li>
            ))}
          </ul>
        )}
        <pre>{pretty(d.preview ?? '')}</pre>
      </div>
    );
  return (
    <div className="detail">
      <pre>{JSON.stringify(d, null, 2)}</pre>
    </div>
  );
}

function pretty(s: string): string {
  try {
    return JSON.stringify(JSON.parse(s), null, 2);
  } catch {
    return s;
  }
}

const FILTERS: [Kind | 'all', string][] = [
  ['all', 'Everything'],
  ['model', 'Model calls'],
  ['tool', 'Tool calls'],
  ['guard', 'Guardrails and crashes'],
];

export function Trace({ run, events, sid }: { run: Run; events: Event[]; sid: string }) {
  const [filter, setFilter] = useState<Kind | 'all'>('all');
  const [open, setOpen] = useState<number | null>(null);
  const rows = events.filter((e) => {
    const k = kindOf(e);
    return k !== null && (filter === 'all' || k === filter);
  });
  return (
    <div className="trace">
      <div className="trace-bar">
        <div className="segmented small" role="radiogroup" aria-label="Filter">
          {FILTERS.map(([id, title]) => (
            <button key={id} role="radio" aria-checked={filter === id} onClick={() => setFilter(id)}>
              {title}
            </button>
          ))}
        </div>
        <button className="link" onClick={() => void download(`/api/sessions/${sid}/runs/${run.id}/trace`, `dryrun-record-${run.id}.json`)}>
          Download the record (JSON)
        </button>
      </div>
      <ul>
        {rows.map((e) => {
          const l = line(e);
          return (
            <li key={e.seq} className={l.bad ? 'bad' : ''}>
              <button aria-expanded={open === e.seq} onClick={() => setOpen(open === e.seq ? null : e.seq)}>
                <time>+{secs(Math.max(0, e.vt - run.startedAtT))}</time>
                <b>{l.who}</b>
                <span>{l.what}</span>
                <small>{l.right}</small>
              </button>
              {open === e.seq && <Detail e={e} />}
            </li>
          );
        })}
      </ul>
      {rows.length === 0 && <p className="empty">Nothing of this kind yet.</p>}
    </div>
  );
}
