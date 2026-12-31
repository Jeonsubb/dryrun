import { useState } from 'react';
import { about, rawPlan, sayPlan, secs } from './format';
import { Idea } from './Idea';
import type { Branch } from './types';

const RANK: Record<Branch['verdict'], number> = { fixes: 0, improves: 1, relapses: 2, no_effect: 3, worsens: 4, unsafe: 5, invalid: 6 };

function verdict(b: Branch, isBaseline: boolean): string {
  if (isBaseline) return b.timeToRecoverS !== null ? `clears by itself after ${secs(b.timeToRecoverS)}` : 'stays broken';
  switch (b.verdict) {
    case 'fixes':
      return `recovers in ${secs(b.timeToRecoverS ?? 0)}`;
    case 'relapses':
      return `breaks again after ${secs(b.relapseAtS ?? 0)}`;
    case 'improves':
      return 'helps, does not fix it';
    case 'no_effect':
      return 'no effect';
    case 'worsens':
      return 'makes it worse';
    case 'unsafe':
      return `deletes ${b.ordersLost} orders`;
    case 'invalid':
      return b.error ?? 'not applicable';
  }
}

const ORIGIN: Partial<Record<Branch['origin'], string>> = { composed: 'built by rehearsal', minimized: 'trimmed by rehearsal', comparison: 'nobody proposed this, for comparison' };

function Row({ b, chosen = false, baseline = false, mine = false }: { b: Branch; chosen?: boolean; baseline?: boolean; mine?: boolean }) {
  const cells = b.strip ? [...b.strip] : [];
  return (
    <tr className={`${chosen ? 'chosen' : ''} ${mine ? 'mine' : ''} v-${baseline ? 'baseline' : b.verdict}`}>
      <th scope="row" title={rawPlan(b.plan)}>
        {baseline ? 'Do nothing' : sayPlan(b.plan)}
        {mine ? <small>your idea</small> : b.searched ? <small>no agent proposed this, found by trying everything</small> : ORIGIN[b.origin] && <small>{ORIGIN[b.origin]}</small>}
        {b.leaves && <small>goes around {b.leaves}</small>}
      </th>
      <td className="strip">
        {cells.length > 0 ? (
          <svg viewBox={`0 0 ${cells.length} 1`} preserveAspectRatio="none" role="img" aria-label={`alerts firing in ${cells.filter((c) => c === '1').length} of ${cells.length} ten-second slots`}>
            {cells.map((c, i) => (
              <rect key={i} x={i + 0.06} width={0.88} height={1} className={c === '1' ? 'on' : 'off'} />
            ))}
          </svg>
        ) : (
          <span className="none" />
        )}
      </td>
      <td className="verdict">
        {verdict(b, baseline)}
        {b.copies > 1 && (
          <small title={b.failedWith.length > 0 ? `Failed with ${b.failedWith.join(', ')}` : 'Also held with more traffic, less traffic, slower services, and a slower database and payment provider'}>
            on {b.held} of {b.copies} copies
          </small>
        )}
      </td>
      <td className="failed">{cells.length > 0 ? about(b.failedRequests) : ''}</td>
      <td className="tier">{baseline ? '' : `tier ${b.maxTier}`}</td>
    </tr>
  );
}

export interface RehearsalData {
  key: string;
  horizonS: number;
  baseline: Branch;
  branches: Branch[];
  chosen: number | null;
  /** What a plain restart would have done. Never picked. */
  comparison?: Branch | null;
  /** Set when no plan of the agents worked and the whole catalog was tried. */
  searched?: { steps: number; copies: number } | null;
  rehearsals: number;
  wallMs: number;
}

/** `path` is where the plans of the visitor can be tried. Only the main table has one. */
export function Rehearsal({ data, path }: { data: RehearsalData; path?: string }) {
  const [all, setAll] = useState(false);
  const [mine, setMine] = useState<Branch[]>([]);
  // When nothing the agents proposed worked, their plans stay on top: they are why the rest was tried.
  const sorted = [...data.branches].sort(
    (a, b) => Number(b.id === data.chosen) - Number(a.id === data.chosen) || Number(a.searched) - Number(b.searched) || (data.searched ? Number(b.origin === 'proposed') - Number(a.origin === 'proposed') : 0) || RANK[a.verdict] - RANK[b.verdict] || a.id - b.id,
  );
  const max = 7;
  // Unsafe plans are always listed: they are the reason this step exists.
  const shown = all ? sorted : sorted.filter((b, i) => i < max || b.verdict === 'unsafe');
  const minutes = Math.round(data.horizonS / 60);
  // In some incidents orders wait and no request fails.
  const counts = [data.baseline, ...data.branches].some((b) => b.failedRequests >= 100);
  return (
    <div className={`rehearsal ${counts ? '' : 'none-fail'}`}>
      <table>
        <caption>
          {data.rehearsals} copies of production, {minutes} minutes each, computed in {data.wallMs < 1000 ? `${Math.round(data.wallMs)} ms` : `${(data.wallMs / 1000).toFixed(1)} s`}
          {data.searched && `. No plan of the agents fixes it, so ${data.searched.steps} other steps from the catalog were tried too, alone and together`}
        </caption>
        <thead>
          <tr>
            <th scope="col">Plan</th>
            <th scope="col" className="axis">
              <span>applied</span>
              <span>{minutes} min later</span>
            </th>
            <th scope="col">What happens</th>
            <th scope="col" className="failed">
              Failed requests
            </th>
            <th scope="col">Risk</th>
          </tr>
        </thead>
        <tbody>
          <Row b={data.baseline} baseline />
          {shown.map((b) => (
            <Row key={b.id} b={b} chosen={b.id === data.chosen} />
          ))}
          {data.comparison && <Row b={data.comparison} />}
          {mine.map((b, i) => (
            <Row key={`mine${i}`} b={b} mine />
          ))}
        </tbody>
      </table>
      <p className="key">
        <i className="on" /> an alert is firing <i className="off" /> healthy
        {data.branches.some((b) => b.copies > 1) && <span>The safest plans that work are run on four more copies whose traffic and speed are 15% off.</span>}
        {sorted.length > shown.length && (
          <button className="link" onClick={() => setAll(true)}>
            show all {sorted.length} plans
          </button>
        )}
      </p>
      {path && <Idea path={path} rehearsal={data.key} onResult={(b) => setMine((m) => [...m.filter((x) => x.label !== b.label), b])} />}
    </div>
  );
}
