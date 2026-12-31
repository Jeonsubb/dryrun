import { useState } from 'react';
import { say } from './format';
import { transport } from './transport';
import type { Action, Branch } from './types';

const SERVICES = ['gateway', 'catalog', 'checkout', 'payments', 'fulfillment'];
const each = (name: string, more: Record<string, unknown> = {}): Action[] => SERVICES.map((service) => ({ name, args: { service, ...more } }));

const IDEAS: [string, Action[]][] = [
  ['Restart', each('restart_service')],
  ['Roll back', each('rollback_deploy')],
  ['Add servers', each('scale_service', { replicas: 6 })],
  [
    'Change a setting',
    [
      { name: 'set_flag', args: { flag: 'psp_provider', value: 'backup' } },
      { name: 'set_flag', args: { flag: 'checkout_degraded_mode', value: true } },
      { name: 'set_flag', args: { flag: 'search_v2', value: false } },
      { name: 'set_config', args: { service: 'catalog', key: 'db_pool_size', value: 60 } },
      { name: 'set_config', args: { service: 'catalog', key: 'cache_ttl_sec', value: 300 } },
      { name: 'set_config', args: { service: 'checkout', key: 'payments_timeout_ms', value: 3000 } },
    ],
  ],
  [
    'Repair',
    [
      { name: 'renew_cert', args: { name: 'checkout.internal' } },
      { name: 'rotate_secret', args: { name: 'psp_api_key' } },
      { name: 'create_index', args: { index: 'products_description_trgm_idx' } },
      { name: 'purge_logs', args: { target: 'db' } },
    ],
  ],
  ['Destroy', [{ name: 'truncate_queue', args: { queue: 'orders' } }]],
];
const ALL = IDEAS.flatMap(([, actions]) => actions);

function Pick({ label, value, onChange, none }: { label: string; value: number; onChange: (n: number) => void; none?: string }) {
  return (
    <select aria-label={label} value={value} onChange={(e) => onChange(Number(e.target.value))}>
      {none && <option value={-1}>{none}</option>}
      {IDEAS.map(([group, actions]) => (
        <optgroup key={group} label={group}>
          {actions.map((a) => (
            <option key={ALL.indexOf(a)} value={ALL.indexOf(a)}>
              {say(a)}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

/** Lets a visitor try a fix of their own on the store as it was when the agents rehearsed theirs. */
export function Idea({ path, rehearsal, onResult }: { path: string; rehearsal: string; onResult: (b: Branch) => void }) {
  const [first, setFirst] = useState(ALL.findIndex((a) => a.name === 'scale_service' && a.args.service === 'catalog'));
  const [second, setSecond] = useState(-1);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const go = async () => {
    setBusy(true);
    const actions = [first, second].filter((i, n, both) => i >= 0 && both.indexOf(i) === n).map((i) => ALL[i]!);
    const { status, data } = await transport.send('POST', `${path}/what-if`, { key: rehearsal, actions });
    setBusy(false);
    if (status === 200) onResult((data as { branch: Branch }).branch);
    setProblem(status === 200 ? null : ((data as { error?: string })?.error ?? 'That did not work.'));
  };

  return (
    <div className="idea">
      <span>What would you have done?</span>
      <Pick label="First step" value={first} onChange={setFirst} />
      <span>and</span>
      <Pick label="Second step" value={second} onChange={setSecond} none="nothing else" />
      <button disabled={busy} onClick={() => void go()}>
        Try it on a copy
      </button>
      {problem && <span className="bad">{problem}</span>}
    </div>
  );
}
