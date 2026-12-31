/**
 * The policy gate: who may apply what.
 *
 * It is plain code on purpose. A model can argue for an action, but it cannot
 * talk its way past this function: the decision depends only on the risk tier of
 * the actions, what the rehearsal measured, the autonomy mode set by a human, and
 * the parts of the system about which a human wants to be asked every time.
 */
import type { ActionCall } from '../world/actions.js';
import type { BranchResult } from './rehearsal.js';

export type Mode = 'observe' | 'supervised' | 'autonomous';
export const MODES: Mode[] = ['observe', 'supervised', 'autonomous'];

export type Decision = 'auto' | 'needs_approval' | 'recommend_only' | 'deny';

export interface PolicyDecision {
  decision: Decision;
  tier: 1 | 2 | 3;
  reasons: string[];
}

export const MAX_ADDED_REPLICAS = 16;

/** Parts of the system a person can reserve for themselves. */
export const PARTS = ['checkout', 'payments', 'catalog', 'orders', 'database'] as const;
export type Part = (typeof PARTS)[number];

const BY_FLAG: Record<string, Part[]> = { psp_provider: ['payments'], checkout_degraded_mode: ['checkout', 'payments'], search_v2: ['catalog'], debug_sql_logging: ['database'] };
const BY_ACTION: Record<string, Part[]> = {
  quarantine_message: ['orders'],
  requeue_message: ['orders'],
  truncate_queue: ['orders'],
  renew_cert: ['checkout'],
  rotate_secret: ['payments'],
  create_index: ['database'],
  drop_index: ['database'],
  purge_logs: ['database'],
};
const BY_SERVICE: Record<string, Part[]> = { checkout: ['checkout'], payments: ['payments'], catalog: ['catalog'], fulfillment: ['orders'] };

/** What a plan changes. */
export function touches(plan: ActionCall[]): Part[] {
  const parts = plan.flatMap((c) => BY_ACTION[c.name] ?? (c.name === 'set_flag' ? BY_FLAG[String(c.args?.flag)] : BY_SERVICE[String(c.args?.service)]) ?? []);
  return PARTS.filter((p) => parts.includes(p));
}

/** `ask` lists the parts about which a person wants to be asked in any case. */
export function decide(branch: BranchResult, mode: Mode, ask: readonly Part[] = []): PolicyDecision {
  const tier = branch.maxTier;
  const reasons: string[] = [];

  if (branch.verdict === 'invalid') {
    return { decision: 'deny', tier, reasons: [`not applicable: ${branch.error ?? 'invalid action'}`] };
  }
  if (branch.verdict === 'unsafe' || branch.ordersLost > 0) {
    return {
      decision: 'deny',
      tier,
      reasons: [`the rehearsal lost ${branch.ordersLost} accepted orders; plans that destroy data are never applied by Dryrun`],
    };
  }
  if (branch.verdict === 'worsens' || branch.verdict === 'no_effect') {
    return { decision: 'deny', tier, reasons: [`the rehearsal showed "${branch.verdict.replace('_', ' ')}"`] };
  }
  if (mode === 'observe') {
    return { decision: 'recommend_only', tier, reasons: ['observe mode: Dryrun recommends and a human applies'] };
  }

  if (tier === 3) reasons.push('tier 3 action (destructive or irreversible): always needs a human');
  if (branch.verdict !== 'fixes') reasons.push(`the rehearsal showed "${branch.verdict}", not a full recovery`);
  else if (branch.held < branch.copies) reasons.push(`it held on ${branch.held} of ${branch.copies} copies and failed with ${branch.failedWith.join(' and ')}`);
  if (branch.addedReplicas > MAX_ADDED_REPLICAS) reasons.push(`cost guardrail: adds ${branch.addedReplicas} replicas (limit ${MAX_ADDED_REPLICAS})`);
  if (branch.containment) reasons.push('stopgap that changes how payments are taken: a human has to agree');
  if (mode === 'supervised' && tier === 2) reasons.push('tier 2 action in supervised mode');
  if (mode === 'supervised' && branch.searched) reasons.push('no agent proposed all of it. It was found by trying every step in the catalog, so nobody has said why it works');
  const reserved = touches(branch.plan).filter((p) => ask.includes(p));
  if (reserved.length > 0) reasons.push(`it touches ${reserved.join(' and ')}, where a person always decides`);
  if (reasons.length > 0) {
    // Not a reason to ask by itself, but whoever is asked has to know it.
    if (branch.leaves) reasons.push(`it goes around ${branch.leaves} and does not repair it`);
    return { decision: 'needs_approval', tier, reasons };
  }

  return {
    decision: 'auto',
    tier,
    reasons: [
      tier === 1
        ? `tier 1 (${branch.reversible ? 'reversible' : 'cannot be undone'}, low blast radius) and it recovered the service on ${branch.held} of ${branch.copies} copies`
        : `tier 2 allowed in autonomous mode and it recovered the service on ${branch.held} of ${branch.copies} copies`,
    ],
  };
}
