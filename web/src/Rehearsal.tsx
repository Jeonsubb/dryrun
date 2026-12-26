import { useState } from 'react';
import { rawPlan, sayPlan, secs } from './format';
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

function Row({ b, chosen, baseline }: { b: Branch; chosen: boolean; baseline: boolean }) {
  const cells = b.strip ? [...b.strip] : [];
  return (
    <tr className={`${chosen ? 'chosen' : ''} v-${baseline ? 'baseline' : b.verdict}`}>
      <th scope="row" title={rawPlan(b.plan)}>
        {baseline ? 'Do nothing' : sayPlan(b.plan)}
        {ORIGIN[b.origin] && <small>{ORIGIN[b.origin]}</small>}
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
  rehearsals: number;
  wallMs: number;
}

export function Rehearsal({ data }: { data: RehearsalData }) {
  const [all, setAll] = useState(false);
  const sorted = [...data.branches].sort((a, b) => Number(b.id === data.chosen) - Number(a.id === data.chosen) || RANK[a.verdict] - RANK[b.verdict] || a.id - b.id);
  const max = 7;
  // Unsafe plans are always listed: they are the reason this step exists.
  const shown = all ? sorted : sorted.filter((b, i) => i < max || b.verdict === 'unsafe');
  const minutes = Math.round(data.horizonS / 60);
  return (
    <div className="rehearsal">
      <table>
        <caption>
          {data.rehearsals} copies of production, {minutes} minutes each, computed in {data.wallMs < 1000 ? `${Math.round(data.wallMs)} ms` : `${(data.wallMs / 1000).toFixed(1)} s`}
        </caption>
        <thead>
          <tr>
            <th scope="col">Plan</th>
            <th scope="col" className="axis">
              <span>applied</span>
              <span>{minutes} min later</span>
            </th>
            <th scope="col">What happens</th>
            <th scope="col">Risk</th>
          </tr>
        </thead>
        <tbody>
          <Row b={data.baseline} chosen={false} baseline />
          {shown.map((b) => (
            <Row key={b.id} b={b} chosen={b.id === data.chosen} baseline={false} />
          ))}
          {data.comparison && <Row b={data.comparison} chosen={false} baseline={false} />}
        </tbody>
      </table>
      <p className="key">
        <i className="on" /> an alert is firing <i className="off" /> healthy
        {data.branches.some((b) => b.copies > 1) && <span>Plans that work are run on four more copies whose traffic and speed are 15% off.</span>}
        {sorted.length > shown.length && (
          <button className="link" onClick={() => setAll(true)}>
            show all {sorted.length} plans
          </button>
        )}
      </p>
    </div>
  );
}
