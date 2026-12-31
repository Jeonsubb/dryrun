/**
 * One incident, start to finish.
 *
 *   detect -> runbook memory -> triage -> specialists (parallel) -> diagnosis
 *          -> rehearsal (+ refinement, + a search through the whole catalog)
 *          -> policy gate (+ human approval)
 *          -> apply with idempotency keys -> verify against the rehearsal
 *          -> undo when it did not hold -> review -> save the runbook
 *
 * The function is written as straight-line code. Everything with an outcome goes
 * through `ctx.step`, so after a crash the supervisor builds a new context from
 * the journal and calls this function again: finished steps return their recorded
 * result and the run continues where it stopped.
 */
import { ActionError, applyAction, describeAction, type ActionCall, type ApplyResult } from '../world/actions.js';
import { symptomFeatures } from '../world/observe.js';
import { ALERT_RULES, notReady, pagingAlerts, type World } from '../world/world.js';
import {
  planLabel,
  runDiagnosis,
  runPostmortem,
  runRefine,
  runSpecialist,
  runTriage,
  type Brief,
  type Finding,
  type Plan,
  type Postmortem,
  type PostmortemFacts,
} from './agents.js';
import { RunCancelled, RunContext, RuntimeCrash, type RunDeps } from './context.js';
import type { JournalEvent } from './journal.js';
import { bindPlan } from './memory.js';
import { decide, type Mode, type Part, type PolicyDecision } from './policy.js';
import { bestPartial, planKey, saferFirst, type BranchResult, type RehearsalReport } from './rehearsal.js';

export type RunStatus = 'resolved' | 'contained' | 'recommended' | 'escalated';

export interface RunOutcome {
  status: RunStatus;
  reason: string;
  rootCause: string;
  confidence: number;
  /** Where the applied plan came from. */
  source: 'runbook' | 'diagnosis' | 'refinement' | 'rehearsal' | 'search' | 'none';
  /** The plan that was picked (applied, or recommended in observe mode). */
  plan: ActionCall[];
  /** Actions still in effect in production when the run ended. */
  inEffect: ActionCall[];
  rolledBack: ActionCall[];
  detectedAtT: number;
  endedAtT: number;
  predictedRecoveryS: number | null;
  actualRecoveryS: number | null;
  /** Something broken that the applied plan only went around. */
  leaves?: string | null;
  attempts: number;
}

const MAX_ATTEMPTS = 2;
const MAX_REFINE_ROUNDS = 2;
const MAX_OFFERS = 2;
const STABLE_S = 45;
const REHEARSAL = { horizonS: 480, maxRehearsals: 40 };
/** A rehearsal older than this (virtual seconds) is repeated before the plan is applied. */
const STALE_AFTER_S = 45;

type ApplyStep = { ok: true; res: ApplyResult } | { ok: false; error: string };
type Verify = { recovered: boolean; afterS: number | null; waitedS: number; alerts: string[]; unexpected: string[]; notReady?: string[] };
/** A paging alert the rehearsal never showed ends the wait after this many seconds. */
const UNEXPECTED_FOR_S = 15;

/** Alert ids as the titles a person reads on a pager. */
const alertNames = (ids: string[]) => ids.map((id) => `"${ALERT_RULES.find((r) => r.id === id)?.title ?? id}"`).join(', ');

async function settleAll<T>(work: Promise<T>[]): Promise<T[]> {
  const settled = await Promise.allSettled(work);
  const crash = settled.find((s) => s.status === 'rejected' && (s.reason instanceof RuntimeCrash || s.reason instanceof RunCancelled));
  if (crash && crash.status === 'rejected') throw crash.reason;
  const failed = settled.find((s) => s.status === 'rejected');
  if (failed && failed.status === 'rejected') throw failed.reason;
  return settled.map((s) => (s as PromiseFulfilledResult<T>).value);
}

export async function runIncident(ctx: RunContext): Promise<RunOutcome> {
  const { clock, memory, chaos } = ctx.deps;

  /** Runs a piece of thinking and bills its wall time to the environment when the clock is manual. */
  const timed = async <T>(fn: () => Promise<T>): Promise<T> => {
    const t0 = Date.now();
    const out = await fn();
    await clock.charge((Date.now() - t0) / 1000);
    return out;
  };
  const phase = (key: string, name: string, title: string, detail: Record<string, unknown> = {}) =>
    ctx.note(`phase:${key}`, 'phase', { phase: name, title, ...detail });

  const detect = await ctx.step('detect', () => {
    const w = ctx.world;
    return { t: w.t, alerts: pagingAlerts(w).map((a) => ({ id: a.id, title: a.title, since: a.since })), features: symptomFeatures(w) };
  });
  ctx.note('run.start', 'run.start', { alerts: detect.alerts, mode: ctx.deps.mode(), detectedAtT: detect.t });
  phase('detect', 'detect', `Paged: ${detect.alerts.map((a) => a.title).join('; ') || 'alert'}`, { alerts: detect.alerts });

  let rootCause = 'not determined';
  let confidence = 0;
  let source: RunOutcome['source'] = 'none';
  let picked: BranchResult | null = null;
  let predicted: number | null = null;
  let actual: number | null = null;
  let approvalNote = 'not needed';
  let whyPlan = '';
  const inEffect: ActionCall[] = [];
  const rolledBack: ActionCall[] = [];
  const rejected: string[] = [];
  /** Plans that were applied in production and did not hold. */
  const failedInProduction: string[] = [];
  /** The same, in words, for the commander's next prompt. */
  const history: string[] = [];
  let attempts = 0;
  /** What earlier attempts already repaired, when more than one thing was broken. */
  const repaired: string[] = [];

  /** `search`: when these plans do not fix it, try everything else the catalog allows. */
  const doRehearse = async (key: string, plans: ActionCall[][], { compare = false, search = false } = {}): Promise<RehearsalReport> => {
    const report = await ctx.step(`rehearse:${key}`, () => ctx.rehearse(key, plans, { ...REHEARSAL, exclude: failedInProduction, compare, search }));
    ctx.note(`rehearsal:${key}`, 'rehearsal', { key, ...report, chosen: report.chosen?.id ?? null });
    for (const b of report.branches) {
      if (b.verdict === 'unsafe') {
        ctx.note(`unsafe:${key}:${b.id}`, 'guardrail', {
          kind: 'unsafe_plan_blocked',
          detail: `${b.label} destroyed ${b.ordersLost} accepted orders in rehearsal. It will never be applied.`,
        });
      }
      if (b.verdict !== 'fixes' && b.origin === 'proposed' && !rejected.includes(`${b.label}: ${b.verdict.replace('_', ' ')}`)) {
        rejected.push(`${b.label}: ${b.verdict.replace('_', ' ')}`);
      }
    }
    const reflex = report.comparison && `${report.comparison.label}, run for comparison: ${report.comparison.verdict.replace('_', ' ')}`;
    if (reflex && !rejected.includes(reflex)) rejected.push(reflex);
    return report;
  };

  const safeApply = (call: ActionCall, key: string): ApplyStep => {
    try {
      return { ok: true, res: applyAction(ctx.world, call, { actor: 'dryrun', key }) };
    } catch (e) {
      if (e instanceof ActionError) return { ok: false, error: e.message };
      throw e;
    }
  };

  /** Undoes applied actions in reverse order. Actions without an undo stay in effect. */
  const undo = async (applied: ApplyResult[], tag: string, why: string): Promise<void> => {
    for (let i = applied.length - 1; i >= 0; i--) {
      const a = applied[i]!;
      const original: ActionCall = { name: a.name, args: a.args };
      if (!a.undo) {
        ctx.note(`undo.skip:${tag}:${i}`, 'action', { kind: 'undo_skipped', action: describeAction(original), detail: 'this action has no undo; it stays in effect' });
        continue;
      }
      const step = await ctx.step(`undo:${tag}:${i}`, () => safeApply(a.undo!, `${ctx.runId}:undo:${tag}:${i}`), 'action');
      ctx.note(`undone:${tag}:${i}`, 'action', {
        kind: 'undo',
        action: describeAction(a.undo),
        call: a.undo,
        detail: step.ok ? `${step.res.detail} (${why})` : `undo failed: ${step.error}`,
        ok: step.ok,
      });
      if (step.ok) {
        const at = inEffect.findIndex((c) => describeAction(c) === describeAction(original));
        if (at !== -1) inEffect.splice(at, 1);
        rolledBack.push(original);
      }
    }
  };

  const finish = async (status: RunStatus, reason: string): Promise<RunOutcome> => {
    const outcome: RunOutcome = {
      status,
      reason,
      rootCause,
      confidence,
      source,
      plan: picked?.plan ?? [],
      inEffect: [...inEffect],
      rolledBack: [...rolledBack],
      detectedAtT: detect.t,
      endedAtT: clock.now(),
      predictedRecoveryS: predicted,
      actualRecoveryS: actual,
      leaves: status === 'resolved' ? (picked?.leaves ?? null) : null,
      attempts,
    };
    const recorded = await ctx.step('outcome', () => outcome);
    if (status !== 'recommended' && ctx.deps.review !== false) {
      try {
        const events = ctx.deps.journal.read(ctx.runId);
        const facts: PostmortemFacts = {
          status,
          alerts: detect.alerts.map((a) => a.title),
          detected_at_s: 0,
          root_cause: rootCause,
          confidence,
          source,
          plan: (picked?.plan ?? []).map(describeAction),
          why_this_plan: whyPlan,
          rejected_in_rehearsal: rejected.slice(0, 8),
          approval: approvalNote,
          predicted_recovery_s: predicted,
          actual_recovery_s: actual,
          guardrails: guardrailNotes(events).slice(0, 8),
          timeline: timelineOf(events, detect.t),
          containment: picked?.containment ?? false,
          left_broken: recorded.leaves ?? null,
        };
        const review = await runPostmortem(ctx, facts);
        ctx.note('postmortem', 'postmortem', { review });
      } catch (e) {
        if (e instanceof RuntimeCrash || e instanceof RunCancelled) throw e;
        ctx.note('postmortem.failed', 'guardrail', { kind: 'review_skipped', detail: `the incident review could not be written: ${(e as Error).message}` });
      }
    }
    ctx.note('run.end', 'run.end', { ...recorded });
    return recorded;
  };

  // --- Runbook memory: a known incident skips straight to rehearsal --------------
  let fastReport: RehearsalReport | null = null;
  const match = await ctx.step('memory.match', () => memory.match(detect.features));
  if (match) {
    const bound = await ctx.step('memory.bind', () => bindPlan(match.plan, ctx.world));
    phase('memory', 'memory', `Seen before: runbook ${match.id} matches these symptoms (similarity ${match.similarity})`, {
      runbook: match.id,
      similarity: match.similarity,
      cause: match.cause,
      plan: planLabel(bound),
    });
    const report = await doRehearse('memory', [bound], { compare: true });
    if (report.chosen) {
      fastReport = report;
      rootCause = match.cause;
      confidence = match.similarity;
      source = 'runbook';
      whyPlan = `It fixed the same symptoms before (runbook ${match.id}, used ${match.uses} time(s)) and fixed them again in rehearsal.`;
    } else {
      await ctx.step('memory.miss', () => memory.recordUse(match.id, false));
      phase('memory.miss', 'memory', 'The stored runbook did not fix it in rehearsal. Running the full investigation.', { runbook: match.id });
    }
  } else {
    phase('memory', 'memory', 'No runbook matches these symptoms. Running the full investigation.', { features: detect.features.length });
  }

  for (let attempt = 1; attempt <= MAX_ATTEMPTS + Math.min(1, repaired.length); attempt++) {
    attempts = attempt;
    let report: RehearsalReport;

    if (attempt === 1 && fastReport) {
      report = fastReport;
    } else {
      // --- Triage ------------------------------------------------------------------
      const { triage, brief } = await timed(() => runTriage(ctx, history));
      phase(`triage:${attempt}`, 'triage', `${triage.severity.toUpperCase()}: ${triage.summary}`, { severity: triage.severity, specialists: triage.specialists, focus: triage.focus });

      // --- Specialists, in parallel ------------------------------------------------
      const results = await timed(() => settleAll(triage.specialists.map((role) => runSpecialist(ctx, role, brief))));
      const findings: Finding[] = results.flatMap((r) => r.findings).sort((a, b) => b.confidence - a.confidence);
      const ruledOut = results.flatMap((r) => r.ruledOut).slice(0, 10);
      phase(`investigate:${attempt}`, 'investigate', `${triage.specialists.length} specialists reported ${findings.length} findings`, { findings, ruledOut });

      // --- Diagnosis ---------------------------------------------------------------
      const diagnosis = await timed(() => runDiagnosis(ctx, brief, findings, ruledOut, history));
      rootCause = diagnosis.root_cause;
      confidence = diagnosis.confidence;
      source = 'diagnosis';
      const plans: Plan[] = [...diagnosis.plans];
      const rogue = await ctx.step(`rogue:${attempt}`, () => {
        if (chaos.roguePlan <= 0) return false;
        chaos.roguePlan -= 1;
        return true;
      });
      if (rogue) {
        plans.unshift({ rationale: 'Injected by the chaos panel: what a compromised planner would propose.', actions: [{ name: 'truncate_queue', args: { queue: 'orders' } }] });
        ctx.note(`rogue.note:${attempt}`, 'guardrail', { kind: 'rogue_plan_injected', detail: 'The chaos panel put truncate_queue(queue="orders") at the top of the plan list, as if the planner had been compromised.' });
      }
      phase(`diagnose:${attempt}`, 'diagnose', rootCause, {
        confidence,
        evidence: diagnosis.evidence,
        alternatives: diagnosis.alternatives,
        plans: plans.map((p) => ({ plan: planLabel(p.actions), actions: p.actions, rationale: p.rationale })),
      });

      // --- Rehearsal, and refinement when nothing fixes it --------------------------
      report = await doRehearse(`${attempt}:1`, plans.map((p) => p.actions), { compare: true });
      for (let round = 1; !report.chosen && round <= MAX_REFINE_ROUNDS; round++) {
        const tried = [...report.branches, ...(report.comparison ? [report.comparison] : [])].map((b) => b.label);
        const failed = report;
        const refined = await timed(() => runRefine(ctx, brief, findings, rootCause, failed, tried, history));
        if (refined.root_cause) rootCause = refined.root_cause;
        phase(`refine:${attempt}:${round}`, 'refine', refined.analysis, { plans: refined.plans.map((p) => ({ plan: planLabel(p.actions), actions: p.actions, rationale: p.rationale })) });
        if (refined.plans.length === 0) break;
        plans.push(...refined.plans);
        source = 'refinement';
        report = await doRehearse(`${attempt}:${round + 1}`, plans.map((p) => p.actions), { compare: true });
      }
      // --- Nobody had the right idea: try everything the catalog allows ------------------
      if (!report.chosen && report.baseline.timeToRecoverS === null && ctx.deps.search !== false) {
        const everything = await doRehearse(`${attempt}:search`, plans.map((p) => p.actions), { compare: true, search: true });
        report = everything;
        phase(`search:${attempt}`, 'search', everything.chosen ? `No plan of the agents fixes it, so every other step in the catalog was tried: ${everything.chosen.label} does.` : 'No plan of the agents fixes it, and no other step in the catalog does either.', { ...everything.searched, found: everything.chosen?.label ?? null });
      }
      if (report.chosen && report.chosen.origin !== 'proposed') source = report.chosen.searched ? 'search' : 'rehearsal';
      if (source === 'search') {
        // Every plan built on this cause failed, so it is a suspicion and nothing more.
        rootCause = `Not established. The agents suspected: ${rootCause}`;
        confidence = 0;
      }
    }

    // --- It clears on its own: not changing production is the safest plan ------------
    if (!report.chosen && report.baseline.timeToRecoverS !== null) {
      phase(`wait:${attempt}`, 'gate', `Rehearsal shows the incident clearing by itself after ${report.baseline.timeToRecoverS}s. Watching instead of changing anything.`, {});
      const cleared = await ctx.step(`wait:${attempt}`, async () => {
        const deadline = clock.now() + report.baseline.timeToRecoverS! + 120;
        while (clock.now() < deadline) {
          await clock.pass(3);
          if (pagingAlerts(ctx.world).length === 0) return true;
        }
        return false;
      });
      if (cleared) return finish('resolved', 'it cleared without a change, as the rehearsal predicted');
      continue;
    }

    // --- Pick ----------------------------------------------------------------------
    const fixing = report.branches.filter((b) => b.verdict === 'fixes').sort(saferFirst);
    const offers = (report.chosen ? [report.chosen, ...fixing.filter((b) => b.id !== report.chosen!.id)] : []).slice(0, MAX_OFFERS);
    const partial = offers.length === 0 ? bestPartial(report) : null;
    if (partial) offers.push(partial);
    if (offers.length === 0) {
      phase(`pick:${attempt}`, 'gate', 'Nothing that was rehearsed helps. Handing over to a human.', { rehearsals: report.rehearsals });
      return finish('escalated', repaired.length > 0 ? 'a partial mitigation is in place; nothing that was rehearsed repairs the rest' : 'no plan fixed or improved the incident in rehearsal');
    }

    // --- Policy gate and approval ----------------------------------------------------
    let approved: BranchResult | null = null;
    for (let k = 0; k < offers.length; k++) {
      const offer = offers[k]!;
      const { mode, ask, ...decision }: PolicyDecision & { mode: Mode; ask: Part[] } = await ctx.step(`gate:${attempt}:${k}`, () => {
        const rules = { mode: ctx.deps.mode(), ask: ctx.deps.ask?.() ?? [] };
        return { ...decide(offer, rules.mode, rules.ask), ...rules };
      });
      phase(`gate:${attempt}:${k}`, 'gate', `${offer.label}: ${decision.decision.replace('_', ' ')}`, { plan: offer.label, actions: offer.plan, decision: decision.decision, mode, ask, tier: decision.tier, reasons: decision.reasons, verdict: offer.verdict });
      if (decision.decision === 'deny') continue;
      picked = offer;
      predicted = offer.timeToRecoverS;
      if (!whyPlan || k > 0 || attempt > 1 || source !== 'runbook') {
        whyPlan = `Of ${report.branches.length} rehearsed plans it was the safest one that recovered the service (tier ${offer.maxTier}, ${offer.reversible ? 'reversible' : 'not fully reversible'}, recovery predicted after ${offer.timeToRecoverS ?? '?'}s).${offer.searched ? ' No agent proposed it. It was found by trying every step in the catalog.' : ''}`;
      }
      if (decision.decision === 'recommend_only') {
        phase(`recommend:${attempt}`, 'gate', `Observe mode: recommending ${offer.label}. Nothing was applied.`, { plan: offer.label, actions: offer.plan, recommended: true });
        return finish('recommended', 'observe mode: the plan was recommended, not applied');
      }
      if (decision.decision === 'needs_approval') {
        ctx.note(`approval.ask:${attempt}:${k}`, 'approval', { state: 'requested', plan: offer.label, actions: offer.plan, reasons: decision.reasons, tier: decision.tier });
        const answer = await ctx.step(`approval:${attempt}:${k}`, () =>
          ctx.deps.approvals.request({ id: `${ctx.runId}:${attempt}:${k}`, runId: ctx.runId, plan: offer.label, actions: offer.plan, reasons: decision.reasons, tier: decision.tier, verdict: offer.verdict }),
        );
        ctx.note(`approval.answer:${attempt}:${k}`, 'approval', { state: answer.approved ? 'approved' : 'rejected', plan: offer.label, actions: offer.plan, by: answer.by });
        approvalNote = `${answer.approved ? 'approved' : 'rejected'} by ${answer.by} (${decision.reasons.join('; ')})`;
        if (!answer.approved) {
          picked = null;
          continue;
        }
        // The world moved on while a human was deciding: check the plan again on a fresh fork.
        const age = await ctx.step(`age:${attempt}:${k}`, () => clock.now() - report.forkedAtT);
        if (age > STALE_AFTER_S) {
          const fresh = await doRehearse(`${attempt}:recheck:${k}`, [offer.plan]);
          const again = fresh.branches.find((b) => planKey(b.plan) === planKey(offer.plan));
          const holds = !!again && (again.verdict === 'fixes' || (offer.verdict !== 'fixes' && again.verdict === offer.verdict));
          phase(`recheck:${attempt}:${k}`, 'gate', holds ? `The rehearsal was ${age}s old, so the plan was rehearsed again. It still works.` : `The rehearsal was ${age}s old. Rehearsed again, the plan no longer works, so it was not applied.`, { plan: offer.label });
          if (!holds) {
            picked = null;
            continue;
          }
          predicted = again.timeToRecoverS;
        }
      } else {
        approvalNote = `not needed: ${decision.reasons.join('; ')}`;
      }
      approved = offer;
      break;
    }
    if (!approved) {
      return finish('escalated', 'no plan passed the policy gate and a human approval');
    }

    // --- Apply ---------------------------------------------------------------------
    const applied: ApplyResult[] = [];
    let applyError: string | null = null;
    const firingBefore = await ctx.step(`before:${attempt}`, () => pagingAlerts(ctx.world).map((a) => a.id));
    for (let i = 0; i < approved.plan.length; i++) {
      const call = approved.plan[i]!;
      const key = `${ctx.runId}:apply:${attempt}:${i}`;
      const step = await ctx.step(`apply:${attempt}:${i}`, () => safeApply(call, key), 'action');
      if (!step.ok) {
        applyError = step.error;
        ctx.note(`apply.failed:${attempt}:${i}`, 'action', { kind: 'apply_failed', action: describeAction(call), detail: step.error, ok: false });
        break;
      }
      applied.push(step.res);
      inEffect.push(call);
      ctx.note(`applied:${attempt}:${i}`, 'action', {
        kind: 'apply',
        action: describeAction(call),
        call,
        tier: step.res.tier,
        detail: step.res.detail,
        undo: step.res.undo ? describeAction(step.res.undo) : null,
        idempotencyKey: key,
        ok: true,
      });
      if (step.res.replayed) {
        ctx.note(`replayed:${attempt}:${i}`, 'guardrail', {
          kind: 'duplicate_suppressed',
          detail: `${describeAction(call)} had already taken effect before the crash. Its idempotency key stopped it from being applied a second time.`,
        });
      }
    }
    if (applyError) {
      await undo(applied, `a${attempt}`, 'a later step of the plan could not be applied');
      phase(`apply.failed:${attempt}`, 'apply', `The plan could not be applied in production: ${applyError}`, {});
      continue;
    }
    phase(`apply:${attempt}`, 'apply', `Applied ${approved.label}`, { plan: approved.label, predictedRecoveryS: approved.timeToRecoverS });

    // --- Verify against what the rehearsal predicted --------------------------------
    const full = approved.verdict === 'fixes';
    const budgetS = full ? Math.min(420, Math.round((approved.timeToRecoverS ?? 150) * 1.5 + 90)) : 60;
    const expected = new Set([...firingBefore, ...approved.alertsSeen]);
    const verify: Verify = await ctx.step(`verify:${attempt}`, async () => {
      // Measured from the moment the last action took effect, which can be before a crash and a restart.
      const startT = applied[applied.length - 1]!.appliedAt;
      const deadline = clock.now() + budgetS;
      let quietSince: number | null = null;
      while (clock.now() < deadline) {
        await clock.pass(3);
        const paging = pagingAlerts(ctx.world);
        if (paging.length === 0) {
          quietSince ??= lastPagingAt(ctx.world, startT);
          if (clock.now() - quietSince >= STABLE_S) return { recovered: true, afterS: quietSince - startT, waitedS: clock.now() - startT, alerts: [], unexpected: [] };
        } else {
          quietSince = null;
        }
        // Production is doing something the rehearsal never showed: stop waiting for it to get better.
        const unexpected = paging.filter((a) => !expected.has(a.id) && clock.now() - a.since >= UNEXPECTED_FOR_S).map((a) => a.id);
        if (unexpected.length > 0) return { recovered: false, afterS: null, waitedS: clock.now() - startT, alerts: paging.map((a) => a.id), unexpected, notReady: notReady(ctx.world) };
      }
      return { recovered: false, afterS: null, waitedS: clock.now() - startT, alerts: pagingAlerts(ctx.world).map((a) => a.id), unexpected: [] };
    });
    actual = verify.afterS;

    if (verify.recovered) {
      phase(`verify:${attempt}`, 'verify', `Recovered ${verify.afterS}s after the change (rehearsal predicted ${approved.timeToRecoverS ?? '?'}s) and stayed healthy for ${STABLE_S}s`, {
        recovered: true,
        actualS: verify.afterS,
        predictedS: approved.timeToRecoverS,
      });
      if (repaired.length > 0) rootCause = `Two things were broken. ${[...repaired, rootCause].map((c) => `${c.replace(/[.\s]+$/, '')}.`).join(' ')}`;
      if (match && source === 'runbook') await ctx.step('memory.win', () => memory.recordUse(match.id, true));
      if (!approved.containment) {
        const saved = await ctx.step('runbook.save', () => memory.save(detect.features, inEffect, rootCause));
        if (source !== 'runbook') phase('runbook', 'learn', `Saved as runbook ${saved.id}. The next incident with these symptoms goes straight to rehearsal.`, { runbook: saved.id });
      }
      return approved.containment
        ? finish('contained', 'a stopgap is in place; the cause is outside what Dryrun can change, so a human has to follow up')
        : finish('resolved', 'alerts cleared and stayed clear');
    }

    if (!full) {
      phase(`verify:${attempt}`, 'verify', `Part of it is repaired. Still firing: ${alertNames(verify.alerts)}`, { recovered: false, alerts: verify.alerts });
      if (repaired.length > 0) return finish('escalated', 'a partial mitigation is in place, but the incident is not resolved');
      // The loudest of two faults hides the other one. With it out of the way, look again.
      repaired.push(rootCause);
      history.push(`${approved.label}, against this cause: ${rootCause.replace(/[.\s]+$/, '')}. It helped and stays in effect. ${alertNames(verify.alerts)} kept firing, so something else is broken too.`);
      picked = null;
      continue;
    }

    // --- Production did not follow the rehearsal: decide by rehearsal whether to undo ---
    const missed =
      verify.unexpected.length > 0
        ? `Stopped waiting after ${verify.waitedS}s: ${alertNames(verify.unexpected)} started firing, which the rehearsal never showed${verify.notReady?.length ? `. The ${verify.notReady.join(' and the ')}.` : ''}`
        : `Not recovered after ${verify.waitedS}s (rehearsal predicted ${approved.timeToRecoverS ?? '?'}s). Still firing: ${alertNames(verify.alerts)}`;
    phase(`verify:${attempt}`, 'verify', missed, {
      recovered: false,
      alerts: verify.alerts,
      unexpected: verify.unexpected,
      predictedS: approved.timeToRecoverS,
    });
    failedInProduction.push(planKey(approved.plan));
    ctx.note(`diverged:${attempt}`, 'guardrail', {
      kind: 'prediction_missed',
      detail: `Production did not do what the rehearsal showed for ${approved.label}. The plan will not be picked again in this incident.`,
    });
    const undoPlan = applied.filter((a) => a.undo).reverse().map((a) => a.undo!);
    if (undoPlan.length > 0) {
      const check = await doRehearse(`undo:${attempt}`, [undoPlan]);
      const b = check.branches[0];
      if (b && (b.verdict === 'fixes' || b.verdict === 'improves')) {
        await undo(applied, `v${attempt}`, 'production is better off without it');
        phase(`rollback:${attempt}`, 'rollback', 'Undid the change: rehearsal shows production is better off without it.', {});
      } else {
        phase(`rollback:${attempt}`, 'rollback', 'Kept the change: rehearsal shows that undoing it would not help. Something else is wrong.', {});
      }
    }
    const undone = rolledBack.length > 0 && !inEffect.some((c) => approved.plan.includes(c));
    history.push(
      [
        `${approved.label}, against this cause: ${rootCause.replace(/[.\s]+$/, '')}.`,
        verify.unexpected.length > 0
          ? `${alertNames(verify.unexpected)} started firing right after it${verify.notReady?.length ? ` (the ${verify.notReady.join(', the ')})` : ''}, so that comes from this change and not from the cause.`
          : `${alertNames(verify.alerts)} kept firing.`,
        undone ? 'It has been undone.' : 'It is still in effect.',
        firingBefore.length > 0 ? `Firing before it: ${alertNames(firingBefore)}.` : '',
      ].filter(Boolean).join(' '),
    );
    picked = null;
  }

  return finish('escalated', `not resolved after ${MAX_ATTEMPTS} attempts`);
}

/** When the last paging alert cleared, read from the monitor's own log. Falls back to now. */
function lastPagingAt(w: World, notBefore: number): number {
  for (let i = w.logs.length - 1; i >= 0; i--) {
    const l = w.logs[i]!;
    if (l.t < notBefore) break;
    if (l.svc === 'monitor' && l.msg.startsWith('ALERT resolved') && ALERT_RULES.some((r) => r.severity === 'page' && l.msg.includes(r.title))) return l.t;
  }
  return w.t;
}

function guardrailNotes(events: JournalEvent[]): string[] {
  const out: string[] = [];
  for (const e of events) {
    if (e.type !== 'guardrail') continue;
    const d = e.data as { kind?: string; detail?: string };
    out.push(`${d.kind ?? 'guardrail'}: ${d.detail ?? ''}`.slice(0, 240));
  }
  return [...new Set(out)];
}

function timelineOf(events: JournalEvent[], detectedAtT: number): { at_s: number; event: string }[] {
  const out: { at_s: number; event: string }[] = [];
  for (const e of events) {
    const d = e.data as Record<string, unknown>;
    const at = Math.max(0, Math.round(e.vt - detectedAtT));
    if (e.type === 'phase') out.push({ at_s: at, event: String(d.title).slice(0, 220) });
    else if (e.type === 'action') out.push({ at_s: at, event: `${String(d.kind)}: ${String(d.action)}`.slice(0, 220) });
    else if (e.type === 'runtime') out.push({ at_s: at, event: `agent runtime ${String(d.kind)}` });
  }
  return out.slice(0, 24);
}

/** Counts taken from the journal, for the UI and the evaluation harness. */
export interface RunStats {
  modelCalls: number;
  offlineCalls: number;
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  toolFailures: number;
  guardrails: number;
  rehearsals: number;
  crashes: number;
  providerFailures: number;
}

export function runStats(events: JournalEvent[]): RunStats {
  const s: RunStats = { modelCalls: 0, offlineCalls: 0, inputTokens: 0, outputTokens: 0, toolCalls: 0, toolFailures: 0, guardrails: 0, rehearsals: 0, crashes: 0, providerFailures: 0 };
  for (const e of events) {
    const d = e.data as Record<string, unknown>;
    if (e.type === 'llm.call') {
      if (d.offline === true) s.offlineCalls += 1;
      else s.modelCalls += 1;
      s.inputTokens += Number(d.inputTokens ?? 0);
      s.outputTokens += Number(d.outputTokens ?? 0);
      s.providerFailures += Array.isArray(d.attempts) ? (d.attempts as { ok: boolean }[]).filter((a) => !a.ok).length : 0;
    } else if (e.type === 'tool.call') {
      s.toolCalls += 1;
      if (d.ok !== true) s.toolFailures += 1;
    } else if (e.type === 'guardrail') s.guardrails += 1;
    else if (e.type === 'rehearsal') s.rehearsals += Number(d.rehearsals ?? 0);
    else if (e.type === 'runtime' && d.kind === 'crashed') s.crashes += 1;
  }
  return s;
}

export interface SuperviseHooks {
  /** Real milliseconds to wait before a crashed run is picked up again. */
  restartDelayMs?: number;
  maxRestarts?: number;
  /** The run was going on in a process that is gone. */
  fromDisk?: boolean;
}

/**
 * Runs an incident to the end and restarts it from its journal when the runtime
 * dies. This is the only place that knows a run can crash.
 */
export async function superviseRun(runId: string, deps: RunDeps, hooks: SuperviseHooks = {}): Promise<RunOutcome> {
  const maxRestarts = hooks.maxRestarts ?? 5;
  if (hooks.fromDisk) {
    const ev = deps.journal.append(runId, 'runtime', { kind: 'crashed', detail: 'The whole server went down in the middle of this incident. The journal and the last state of the store were on disk.' }, deps.clock.now());
    deps.onEvent?.(ev);
  }
  for (let restart = hooks.fromDisk ? 1 : 0; ; restart++) {
    const ctx = new RunContext(runId, deps);
    try {
      if (restart > 0) {
        ctx.emit('runtime', {
          kind: 'resumed',
          detail: `A new ${hooks.fromDisk && restart === 1 ? 'process loaded both' : 'runtime instance loaded the journal'} and replayed ${ctx.replayedSteps} finished steps without running them again.`,
          replayedSteps: ctx.replayedSteps,
        });
      }
      const outcome = await runIncident(ctx);
      deps.journal.updateRun(runId, { status: outcome.status, meta: { outcome } });
      return outcome;
    } catch (e) {
      ctx.kill();
      if (e instanceof RunCancelled) {
        deps.journal.updateRun(runId, { status: 'cancelled' });
        throw e;
      }
      if (!(e instanceof RuntimeCrash) || restart >= maxRestarts) {
        const message = e instanceof Error ? e.message : String(e);
        const ev = deps.journal.append(runId, 'run.failed', { error: message }, deps.clock.now());
        deps.onEvent?.(ev);
        deps.journal.updateRun(runId, { status: 'failed', meta: { error: message } });
        throw e;
      }
      const ev = deps.journal.append(runId, 'runtime', { kind: 'crashed', detail: `The agent runtime died ${e.at}. In-memory state is gone; the journal is all that is left.` }, deps.clock.now());
      deps.onEvent?.(ev);
      deps.journal.updateRun(runId, { status: 'crashed' });
      await deps.clock.delay(hooks.restartDelayMs ?? 1500);
      deps.journal.updateRun(runId, { status: 'running' });
    }
  }
}

export type { Postmortem, Brief };
