import type { Mark, State } from './store';
import { pct } from './format';

const W = 300;
const H = 56;

interface ChartSpec {
  title: string;
  series: string[];
  max: (values: number[]) => number;
  limit: number;
  /** Which side of the limit is bad. */
  bad: 'below' | 'above';
  show: (v: number) => string;
}

const CHARTS: ChartSpec[] = [
  { title: 'Checkout success', series: ['http.checkout.success_rate'], max: () => 1, limit: 0.97, bad: 'below', show: (v) => pct(v) },
  { title: 'Browse success', series: ['http.browse.success_rate'], max: () => 1, limit: 0.98, bad: 'below', show: (v) => pct(v) },
  { title: 'Search success', series: ['http.search.success_rate'], max: () => 1, limit: 0.97, bad: 'below', show: (v) => pct(v) },
  { title: 'Checkout p95', series: ['http.checkout.p95_ms'], max: (v) => Math.max(5000, ...v), limit: 2500, bad: 'above', show: (v) => `${(v / 1000).toFixed(1)} s` },
  { title: 'Database CPU', series: ['db.cpu_util'], max: () => 1.2, limit: 0.9, bad: 'above', show: (v) => pct(Math.min(v, 1)) },
  { title: 'Orders waiting', series: ['queue.orders.depth'], max: (v) => Math.max(600, ...v), limit: 400, bad: 'above', show: (v) => String(Math.round(v)) },
];

const latest = (spec: ChartSpec, state: State) => (state.hist[spec.series[0]!] ?? []).at(-1);
const isMissed = (spec: ChartSpec, v: number | undefined) => v !== undefined && (spec.bad === 'below' ? v < spec.limit : v > spec.limit);

function Chart({ spec, state }: { spec: ChartSpec; state: State }) {
  const values = state.hist[spec.series[0]!] ?? [];
  const n = state.historyPoints;
  const top = spec.max(values);
  const x = (i: number) => ((n - values.length + i) / (n - 1)) * W;
  const y = (v: number) => H - 3 - (Math.min(v, top) / top) * (H - 6);
  const last = latest(spec, state) ?? 0;
  const isBad = isMissed(spec, last);
  const path = values.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join('');
  const now = state.env?.t ?? 0;
  const span = (n - 1) * state.stride;
  const marks = state.marks.filter((m) => m.t >= now - span);
  const mx = (m: Mark) => W - ((now - m.t) / span) * W;
  return (
    <figure className={isBad ? 'chart bad' : 'chart'}>
      <figcaption>
        <span>{spec.title}</span>
        <b>{values.length ? spec.show(last) : ''}</b>
      </figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`${spec.title}: ${spec.show(last)}`}>
        <line className="limit" x1="0" x2={W} y1={y(spec.limit)} y2={y(spec.limit)} />
        {marks.map((m) => (
          <line key={`${m.kind}${m.t}${m.label}`} className={`mark ${m.kind}`} x1={mx(m)} x2={mx(m)} y1="0" y2={H}>
            <title>{m.label}</title>
          </line>
        ))}
        <path d={path} />
      </svg>
    </figure>
  );
}

export function Storefront({ state }: { state: State }) {
  const env = state.env;
  const paging = env?.alerts.filter((a) => a.severity === 'page') ?? [];
  // An alert goes off once an objective has been missed for a while. Until then the charts are red already.
  const missed = CHARTS.some((c) => isMissed(c, latest(c, state)));
  return (
    <section className="storefront" aria-label="Storefront">
      <div className="head">
        <h2>The storefront</h2>
        <p className={paging.length || missed ? 'alerts bad' : 'alerts'} aria-live="polite">
          {!env ? '' : paging.length ? paging.map((a) => a.title).join('. ') + '.' : missed ? 'An objective is missed. No alert yet.' : 'Every objective is met.'}
        </p>
        <ul className="legend">
          <li className="fault">fault</li>
          <li className="change">change by Dryrun</li>
        </ul>
      </div>
      <div className="charts">
        {CHARTS.map((c) => (
          <Chart key={c.title} spec={c} state={state} />
        ))}
      </div>
      <ul className="services">
        {env?.services.map((s) => (
          <li key={s.id} className={s.status !== 'running' || s.readyPct < 100 ? 'bad' : ''}>
            <b>{s.id}</b> {s.version}
            <span>
              {s.replicas} replicas{s.status !== 'running' ? `, ${s.status}` : ''}
              {s.readyPct < 100 ? `, ${s.readyPct}% ready` : ''}
              {s.memPct >= 80 ? `, ${s.memPct}% memory` : ''}
            </span>
          </li>
        ))}
        {env && (
          <li>
            <b>payments go to</b> {env.psp.selected}
            <span>{env.orders.accepted.toLocaleString('en-US')} orders taken, {env.orders.lost} lost</span>
          </li>
        )}
      </ul>
    </section>
  );
}
