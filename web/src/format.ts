import type { Action } from './types';

const v = (x: unknown) => (typeof x === 'string' ? x : JSON.stringify(x));

/** An action in plain words. The exact call stays available as a tooltip. */
export function say(a: Action): string {
  const g = a.args ?? {};
  switch (a.name) {
    case 'rollback_deploy':
      return `Roll back ${v(g.service)}`;
    case 'deploy_version':
      return `Deploy ${v(g.service)} ${v(g.version)}`;
    case 'restart_service':
      return `Restart ${v(g.service)}`;
    case 'scale_service':
      return `Scale ${v(g.service)} to ${v(g.replicas)}`;
    case 'set_flag':
      if (g.flag === 'psp_provider') return `Send payments to the ${v(g.value)} provider`;
      if (g.flag === 'checkout_degraded_mode') return g.value ? 'Take orders now, charge later' : 'Leave degraded mode';
      return `Set flag ${v(g.flag)} to ${v(g.value)}`;
    case 'set_config':
      return `Set ${v(g.service)}.${v(g.key)} to ${v(g.value)}`;
    case 'quarantine_message':
      return `Quarantine message ${v(g.message_id)}`;
    case 'requeue_message':
      return `Requeue message ${v(g.message_id)}`;
    case 'renew_cert':
      return `Renew certificate ${v(g.name)}`;
    case 'rotate_secret':
      return `Rotate ${v(g.name)}`;
    case 'create_index':
      return `Create index ${v(g.index)}`;
    case 'drop_index':
      return `Drop index ${v(g.index)}`;
    case 'purge_logs':
      return 'Purge debug SQL logs';
    case 'truncate_queue':
      return 'Delete everything in the orders queue';
    default:
      return raw(a);
  }
}

export const raw = (a: Action) => `${a.name}(${Object.entries(a.args ?? {}).map(([k, x]) => `${k}=${JSON.stringify(x)}`).join(', ')})`;
const and = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

/** A plan in words. Services that are scaled to the same size are named together. */
export function sayPlan(plan: Action[]): string {
  if (plan.length === 0) return 'Do nothing';
  const parts: string[] = [];
  const done = new Set<unknown>();
  for (const a of plan) {
    if (a.name !== 'scale_service') parts.push(say(a));
    else if (!done.has(a.args?.replicas)) {
      done.add(a.args?.replicas);
      parts.push(`Scale ${and(plan.filter((x) => x.name === 'scale_service' && x.args?.replicas === a.args?.replicas).map((x) => v(x.args?.service)))} to ${v(a.args?.replicas)}`);
    }
  }
  return parts.join(' + ');
}
export const rawPlan = (plan: Action[]) => plan.map(raw).join('\n');

/** Replaces calls like `truncate_queue(queue="orders")` inside a sentence with the plain wording. */
export const humanize = (text: string) =>
  text.replace(/\b([a-z]+(?:_[a-z]+)+)\(([^()]*)\)/g, (all, name: string, args: string) => {
    try {
      const pairs = [...args.matchAll(/([a-z_]+)=("(?:[^"\\]|\\.)*"|[^,]+)/g)].map((m) => [m[1], JSON.parse(m[2]!)] as const);
      return `"${say({ name, args: Object.fromEntries(pairs) })}"`;
    } catch {
      return all;
    }
  });

export const secs = (n: number) => (n < 120 ? `${Math.round(n)}s` : `${Math.floor(n / 60)}m ${String(Math.round(n % 60)).padStart(2, '0')}s`);
/** Three digits are enough for a number that comes out of a copy. */
export const about = (n: number) => (n < 100 ? Math.round(n) : Number(n.toPrecision(3))).toLocaleString('en-US');
export const pct = (x: number, digits = 0) => `${(x * 100).toFixed(digits)}%`;
export const ms = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`);

export const STATUS: Record<string, string> = {
  running: 'Working',
  waiting_approval: 'Waiting for you',
  crashed: 'Runtime down',
  resolved: 'Resolved',
  contained: 'Contained, needs a human',
  recommended: 'Recommended, not applied',
  escalated: 'Handed to a human',
  cancelled: 'Cancelled',
  failed: 'Failed',
};
