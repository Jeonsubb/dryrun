/**
 * The policy gate: who may apply what.
 *
 * It is plain code on purpose. A model can argue for an action, but it cannot
 * talk its way past this function: the decision depends only on the risk tier of
 * the actions, what the rehearsal measured, and the autonomy mode set by a human.
 */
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

export function decide(branch: BranchResult, mode: Mode): PolicyDecision {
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
        ? `tier 1 (reversible, low blast radius) and it recovered the service on ${branch.held} of ${branch.copies} copies`
        : `tier 2 allowed in autonomous mode and it recovered the service on ${branch.held} of ${branch.copies} copies`,
    ],
  };
}
