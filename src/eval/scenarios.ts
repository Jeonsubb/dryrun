/**
 * The evaluation set. Every scenario starts from a healthy environment with its
 * own random seed, breaks it, and waits until the monitor pages.
 *
 * Three groups:
 *  - catalog: the thirteen faults a visitor can inject from the console;
 *  - confounded: the same kind of fault plus an unrelated change two seconds after it,
 *    so that "revert whatever changed last" is the wrong answer;
 *  - double: two independent faults at once, which no single action repairs.
 */
import { deployVersion } from '../world/actions.js';
import { FAULTS, injectFault } from '../world/faults.js';
import { advance, createWorld, pagingAlerts, recordChange, type World } from '../world/world.js';

export type Group = 'catalog' | 'confounded' | 'double';

export interface Scenario {
  id: string;
  group: Group;
  title: string;
  /** Faults that are really present. */
  faults: string[];
  break: (w: World) => void;
}

/** A change that has nothing to do with the incident but lands right before it. */
const DECOYS: Record<string, (w: World) => void> = {
  payments_deploy: (w) => deployVersion(w, 'payments', '3.6.4', 'r.gupta', 'redeploy of 3.6.4'),
  catalog_deploy: (w) => deployVersion(w, 'catalog', '5.2.2', 's.lee', 'release 5.2.2'),
  fulfillment_config: (w) => {
    w.services.fulfillment.config.batch_size = 20;
    recordChange(w, 'config', 'fulfillment.batch_size', 'fulfillment.batch_size: 10 -> 20', 'h.choi');
  },
  gateway_timeout: (w) => {
    w.services.gateway.config.request_timeout_ms = 15000;
    recordChange(w, 'config', 'gateway.request_timeout_ms', 'gateway.request_timeout_ms: 10000 -> 15000', 'dev.arjun');
  },
};

const confounded: [string, string][] = [
  ['poison_message', 'fulfillment_config'],
  ['psp_key_expired', 'payments_deploy'],
  ['cert_expired', 'gateway_timeout'],
  ['disk_full', 'catalog_deploy'],
  ['traffic_surge', 'gateway_timeout'],
  ['psp_brownout', 'payments_deploy'],
];

const doubles: [string, string][] = [
  ['bad_deploy', 'poison_message'],
  ['cache_ttl', 'psp_key_expired'],
  ['cert_expired', 'conn_leak'],
  ['slow_query', 'bad_timeout'],
];

export const SCENARIOS: Scenario[] = [
  ...FAULTS.map((f): Scenario => ({ id: f.id, group: 'catalog', title: f.title, faults: [f.id], break: (w) => void injectFault(w, f.id) })),
  ...confounded.map(
    ([fault, decoy]): Scenario => ({
      id: `${fault}+${decoy}`,
      group: 'confounded',
      title: `${fault} with an innocent ${decoy.replace('_', ' ')} change just before it`,
      faults: [fault],
      break: (w) => {
        injectFault(w, fault);
        advance(w, 2);
        DECOYS[decoy]!(w);
      },
    }),
  ),
  ...doubles.map(
    ([a, b]): Scenario => ({
      id: `${a}+${b}`,
      group: 'double',
      title: `${a} and ${b} at the same time`,
      faults: [a, b],
      break: (w) => {
        injectFault(w, a);
        injectFault(w, b);
      },
    }),
  ),
];

/** Builds the broken environment for one trial. */
export function setUp(s: Scenario, seed: number): World {
  const w = createWorld(seed, 660);
  s.break(w);
  for (let i = 0; i < 900 && pagingAlerts(w).length === 0; i++) advance(w, 1);
  if (pagingAlerts(w).length === 0) throw new Error(`${s.id} never paged with seed ${seed}`);
  // A pager takes a moment to reach anybody.
  advance(w, 15);
  return w;
}
