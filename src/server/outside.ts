/**
 * An incident handled by somebody else's agent.
 *
 * The outside agent brings its own model and its own reasoning. It gets the same
 * tool layer, rehearsal, policy gate, idempotent apply and journal as the built-in
 * agents, so its work shows up in the console like any other incident.
 *
 * `apply` always rehearses first, whether or not the agent asked for a rehearsal,
 * and the approval of a risky plan can only be given in the console. The agent has
 * no call that skips either step.
 */
import type { RunContext } from '../runtime/context.js';
import type { RunOutcome } from '../runtime/orchestrator.js';
import { decide, type Mode, type Part } from '../runtime/policy.js';
import { planKey, saferFirst, type BranchResult, type RehearsalReport } from '../runtime/rehearsal.js';
import { ActionError, actionKey, applyAction, describeAction, type ActionCall, type ApplyResult } from '../world/actions.js';
import { FAULT_BY_ID } from '../world/faults.js';
import { ALERT_RULES, notReady, pagingAlerts } from '../world/world.js';

const HORIZON_S = 480;
/** The service has to stay healthy this long after a change before the incident counts as over. */
const STABLE_S = 45;
/** An approval given for a rehearsal older than this is checked again on a fresh copy. */
const STALE_AFTER_S = 45;
/** Plans the rehearsal added on its own that are worth showing to the agent. */
const MAX_EXTRAS = 4;

export interface OutsideHooks {
  /** Ends the incident in the console. */
  finish: (outcome: RunOutcome) => void;
}

interface Applied {
  plan: ActionCall[];
  results: ApplyResult[];
  at: number;
  predictedS: number | null;
  alertsExpected: Set<string>;
  /** Something broken that the plan only went around. */
  leaves: string | null;
}

const title = (id: string) => ALERT_RULES.find((r) => r.id === id)?.title ?? id;

/** What the agent gets to see of a rehearsed plan. */
function digest(b: BranchResult, mode: Mode, ask: Part[]): Record<string, unknown> {
  if (b.verdict === 'invalid') return { actions: b.plan, result: b.verdict, error: b.error };
  const gate = decide(b, mode, ask);
  return {
    actions: b.plan,
    result: b.verdict,
    recovers_after_s: b.timeToRecoverS,
    ...(b.relapseAtS !== null ? { breaks_again_after_s: b.relapseAtS } : {}),
    ...(b.ordersLost > 0 ? { orders_deleted: b.ordersLost } : {}),
    ...(b.containment ? { stopgap: 'keeps orders coming in, does not remove the cause' } : {}),
    ...(b.leaves ? { leaves_broken: b.leaves } : {}),
    ...(b.verdict === 'fixes' ? { held_on: b.copies > 1 ? `${b.held} of ${b.copies} copies` : 'not tried on the 15% off copies: two safer plans came first' } : {}),
    ...(b.failedWith.length > 0 ? { failed_with: b.failedWith } : {}),
    ...(b.finalAlerts.length > 0 ? { still_firing: b.finalAlerts.map(title) } : {}),
    if_you_apply_it: gate.decision === 'auto' ? 'applied at once' : gate.decision === 'needs_approval' ? `waits for a person: ${gate.reasons.join('; ')}` : `refused: ${gate.reasons.join('; ')}`,
    reversible: b.reversible,
  };
}

export class OutsideIncident {
  private n = 0;
  private applied: Applied | null = null;
  private readonly failed: string[] = [];
  private readonly inEffect: ActionCall[] = [];
  private cause = '';
  private waiting: { key: string; answer: Promise<{ approved: boolean; by: string }>; rehearsedAt: number; askedMs: number } | null = null;
  private undoneAt: number | null = null;
  over = false;

  /** Shows up in the change log. Names of people and of other tools do not start with "dryrun". */
  private readonly actor: string;
  private readonly startedAt: number;

  constructor(
    private readonly ctx: RunContext,
    agent: string,
    private readonly hooks: OutsideHooks,
  ) {
    this.actor = `dryrun for ${agent}`;
    this.startedAt = ctx.world.t;
    const alerts = pagingAlerts(ctx.world).map((a) => ({ id: a.id, title: a.title, since: a.since }));
    ctx.emit('run.start', { alerts, mode: ctx.deps.mode(), detectedAtT: ctx.world.t, agent });
    ctx.emit('phase', { phase: 'detect', title: `${agent} connected over MCP. ${alerts.length > 0 ? `Firing: ${alerts.map((a) => a.title).join('; ')}` : 'No alert is firing yet.'}`, alerts });
  }

  async tool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const out = await this.ctx.tool('outside agent', name, args);
    return out.data;
  }

  rehearse(plans: ActionCall[][]): Record<string, unknown> {
    const report = this.run(plans, `outside:${++this.n}`, true);
    const { mode, ask } = this.rules();
    const mine = report.branches.filter((b) => b.origin === 'proposed');
    const added = report.branches.filter((b) => b.origin !== 'proposed' && !b.searched);
    const found = report.branches.filter((b) => b.searched && b.verdict === 'fixes').sort(saferFirst).slice(0, MAX_EXTRAS);
    const useful = added
      .filter((b) => b.verdict === 'fixes' || b.id === report.chosen?.id)
      .sort(saferFirst)
      .slice(0, MAX_EXTRAS);
    // Every step of the best plan is needed: the rehearsal drops the ones that are not.
    const inBest = (b: BranchResult) =>
      !!report.chosen && b.plan.length < report.chosen.plan.length && b.plan.every((c) => report.chosen!.plan.some((x) => actionKey(x) === actionKey(c)));
    const show = (b: BranchResult) => ({ ...digest(b, mode, ask), ...(b.verdict !== 'fixes' && inBest(b) ? { but: 'the best plan needs this step together with others' } : {}) });
    return {
      copies_run: report.rehearsals,
      simulated_minutes: HORIZON_S / 60,
      if_nothing_is_done: report.baseline.timeToRecoverS === null ? 'stays broken' : `clears by itself after ${report.baseline.timeToRecoverS}s`,
      your_plans: mine.map(show),
      ...(added.length > 0
        ? {
            variations_tried: `${added.length} more made from your actions (each one alone, combined, or with steps left out). ${useful.length > 0 ? 'These fix it:' : mine.some((b) => b.verdict === 'fixes') ? 'None is better than yours.' : 'None of them fixes it either.'}`,
            ...(useful.length > 0 ? { variations: useful.map((b) => digest(b, mode, ask)) } : {}),
          }
        : {}),
      ...(report.searched
        ? {
            whole_catalog: `Since that did not fix it, the other ${report.searched.steps} steps the catalog allows were tried too, alone and together with yours. ${found.length > 0 ? 'This works. Find out why before you apply it:' : 'Nothing there fixes it either.'}`,
            ...(found.length > 0 ? { found: found.map((b) => digest(b, mode, ask)) } : {}),
          }
        : {}),
      best: report.chosen ? report.chosen.plan : null,
      note: report.chosen
        ? 'best = lowest risk first, then reversible, then fewest steps, then fastest. Copies differ from the store in traffic and speed only, so check recovery_status after applying.'
        : 'Nothing here fixes the incident. Look for another cause, or call in a person.',
    };
  }

  private rules(): { mode: Mode; ask: Part[] } {
    return { mode: this.ctx.deps.mode(), ask: this.ctx.deps.ask?.() ?? [] };
  }

  private run(plans: ActionCall[][], key: string, search = false): RehearsalReport {
    const report = this.ctx.rehearse(key, plans, { horizonS: HORIZON_S, exclude: this.failed, search });
    this.ctx.emit('rehearsal', { key, ...report, chosen: report.chosen?.id ?? null });
    for (const b of report.branches)
      if (b.verdict === 'unsafe') this.ctx.emit('guardrail', { kind: 'unsafe_plan_blocked', detail: `${b.label} destroyed ${b.ordersLost} accepted orders in rehearsal. It will never be applied.` });
    return report;
  }

  async apply(plan: ActionCall[], cause: string, waitMs: number): Promise<Record<string, unknown>> {
    if (cause) this.cause = cause;
    const key = planKey(plan);
    const { ctx } = this;

    if (!this.waiting || this.waiting.key !== key) {
      const report = this.run([plan], `gate:${++this.n}`);
      const b = report.branches.find((x) => planKey(x.plan) === key)!;
      const { mode, ask } = this.rules();
      const d = decide(b, mode, ask);
      ctx.emit('phase', { phase: 'gate', title: `${b.label}: ${d.decision.replace('_', ' ')}`, plan: b.label, actions: b.plan, decision: d.decision, mode, ask, tier: d.tier, reasons: d.reasons, verdict: b.verdict });
      if (d.decision === 'deny' || d.decision === 'recommend_only') return { applied: false, refused_because: d.reasons, rehearsal: digest(b, mode, ask) };
      if (d.decision === 'auto') return this.commit(plan, b);
      this.waiting = {
        key,
        rehearsedAt: ctx.world.t,
        askedMs: Date.now(),
        answer: ctx.deps.approvals.request({ id: `${ctx.runId}:${this.n}`, runId: ctx.runId, plan: b.label, actions: b.plan, reasons: d.reasons, tier: d.tier, verdict: b.verdict }),
      };
    }

    const answer = await Promise.race([this.waiting.answer, new Promise<null>((r) => setTimeout(() => r(null), waitMs))]);
    if (!answer) return { applied: false, waiting_for: 'a person has to approve this plan in the console. Call apply_plan again with the same actions to keep waiting.' };
    const { rehearsedAt, askedMs } = this.waiting;
    this.waiting = null;
    ctx.emit('approval', { state: answer.approved ? 'approved' : 'rejected', plan: plan.map(describeAction).join(' + '), actions: plan, by: answer.by });
    if (!answer.approved) return { applied: false, refused_because: [`rejected by ${answer.by}`] };
    const report = this.run([plan], ctx.world.t - rehearsedAt > STALE_AFTER_S ? `recheck:${this.n}` : `gate:approved:${this.n}`);
    const again = report.branches.find((x) => planKey(x.plan) === key)!;
    if (again.verdict !== 'fixes' && again.verdict !== 'improves' && again.verdict !== 'relapses')
      return { applied: false, refused_because: ['the store moved on while the approval was pending, and the plan no longer works'], rehearsal: digest(again, this.rules().mode, this.rules().ask) };
    return { ...this.commit(plan, again), approved_by: answer.by, approved_after_s_of_your_time: Math.round((Date.now() - askedMs) / 1000) };
  }

  private commit(plan: ActionCall[], b: BranchResult): Record<string, unknown> {
    const { ctx } = this;
    const before = pagingAlerts(ctx.world).map((a) => a.id);
    const results: ApplyResult[] = [];
    try {
      plan.forEach((call, i) => {
        const key = `${ctx.runId}:outside:${this.n}:${i}`;
        const res = applyAction(ctx.world, call, { actor: this.actor, key });
        results.push(res);
        this.inEffect.push(call);
        ctx.emit('action', { kind: 'apply', action: describeAction(call), call, tier: res.tier, detail: res.detail, undo: res.undo ? describeAction(res.undo) : null, idempotencyKey: key, ok: true });
      });
    } catch (e) {
      if (!(e instanceof ActionError)) throw e;
      for (const r of [...results].reverse()) if (r.undo) applyAction(ctx.world, r.undo, { actor: this.actor });
      this.inEffect.length -= results.length;
      ctx.emit('action', { kind: 'apply_failed', action: plan.map(describeAction).join(' + '), detail: e.message, ok: false });
      return { applied: false, refused_because: [e.message] };
    }
    this.applied = { plan, results, at: ctx.world.t, predictedS: b.timeToRecoverS, alertsExpected: new Set([...before, ...b.alertsSeen]), leaves: b.leaves };
    const undoable = results.some((r) => r.undo);
    return {
      applied: true,
      predicted_recovery_s: b.timeToRecoverS,
      next: `Call recovery_status until it says recovered. The store can behave differently from the rehearsal.${undoable ? ' If it does, undo_change takes this change back.' : ' This change cannot be taken back.'}`,
    };
  }

  /** Takes the last change back, unless a rehearsal shows that the store would be worse off without it. */
  undo(): Record<string, unknown> {
    const { ctx } = this;
    const a = this.applied;
    if (!a) return { undone: false, refused_because: ['no change of yours is in effect'] };
    const plan = a.results.filter((r) => r.undo).reverse().map((r) => r.undo!);
    if (plan.length === 0) return { undone: false, refused_because: ['nothing in this change can be taken back'] };
    const report = this.run([plan], `undo:${++this.n}`);
    const b = report.branches.find((x) => planKey(x.plan) === planKey(plan))!;
    if (b.verdict === 'worsens' || b.verdict === 'unsafe' || b.verdict === 'invalid')
      return { undone: false, refused_because: [`the rehearsal shows the store would be worse off without the change${b.finalAlerts.length > 0 ? `: ${b.finalAlerts.map(title).join(', ')}` : ''}`] };
    plan.forEach((call, i) => {
      const res = applyAction(ctx.world, call, { actor: this.actor, key: `${ctx.runId}:outside:undo:${this.n}:${i}` });
      ctx.emit('action', { kind: 'undo', action: describeAction(call), call, detail: `${res.detail} (taken back by the agent)`, ok: true });
    });
    const kept = a.results.filter((r) => !r.undo).map((r) => describeAction({ name: r.name, args: r.args }));
    this.inEffect.length = 0;
    this.applied = null;
    this.undoneAt = ctx.world.t;
    const key = planKey(a.plan);
    if (!this.failed.includes(key)) this.failed.push(key);
    return { undone: true, ...(kept.length > 0 ? { still_in_effect: kept } : {}), next: 'That plan is off the table for this incident. The cause you found can still be right: rehearse another plan for it. Alerts the change set off clear after about 30s.' };
  }

  status(): Record<string, unknown> {
    const { ctx } = this;
    const w = ctx.world;
    const paging = pagingAlerts(w);
    const base = { now_t: w.t, firing: paging.map((a) => ({ title: a.title, firing_for_s: w.t - a.since })) };
    const a = this.applied;
    if (!a) return { ...base, recovered: false, note: `${paging.length > 0 ? '' : 'No alert is firing. '}${this.undoneAt === null ? 'You have not changed anything yet.' : `Your last change was taken back ${w.t - this.undoneAt}s ago and nothing of yours is in effect.`}` };
    const since = w.t - a.at;
    const out = { ...base, seconds_since_change: since, predicted_recovery_s: a.predictedS };
    const unexpected = paging.filter((p) => !a.alertsExpected.has(p.id));
    const late = paging.length > 0 && since > Math.min(420, (a.predictedS ?? 150) * 1.5 + 90);
    if (unexpected.length > 0 || late) {
      const key = planKey(a.plan);
      if (!this.failed.includes(key)) {
        this.failed.push(key);
        ctx.emit('guardrail', { kind: 'prediction_missed', detail: `Production did not do what the rehearsal showed for ${a.plan.map(describeAction).join(' + ')}. The plan will not be picked again in this incident.` });
      }
      return {
        ...out,
        recovered: false,
        diverged: unexpected.length > 0 ? `${unexpected.map((p) => p.title).join(', ')} started firing, which the rehearsal never showed` : 'the store has not recovered in the predicted time',
        ...(notReady(w).length > 0 ? { what_broke: notReady(w).map((x) => `the ${x}`) } : {}),
        next: a.results.some((r) => r.undo) ? 'Call undo_change to take the change back, then look again.' : 'This change cannot be taken back. Look for what else is wrong.',
      };
    }
    if (paging.length > 0) return { ...out, recovered: false };
    const lastBad = this.lastPagingAt(a.at);
    const quiet = w.t - lastBad;
    if (quiet < STABLE_S) return { ...out, recovered: false, healthy_for_s: quiet, note: `Counts as recovered after ${STABLE_S}s without an alert.` };
    this.end(a, lastBad - a.at);
    const left = [
      ...(a.leaves ? [`repair ${a.leaves}: your plan only went around it`] : []),
      ...(w.queue.dlq.length > 0 ? [`${w.queue.dlq.map((m) => m.id).join(', ')} in the dead-letter queue of orders`] : []),
    ];
    return {
      ...out,
      recovered: true,
      recovered_after_s: lastBad - a.at,
      alerts_fired_for_s_in_total: lastBad - this.firstAlertAt(),
      ...(left.length > 0 ? { left_for_a_person: left } : {}),
      // Only a simulated store can tell. Now that it is over, the agent may compare.
      what_was_really_broken: w.faults.map((f) => FAULT_BY_ID[f.id]?.truth.rootCause ?? f.id),
    };
  }

  /** When the pager first went off in this incident, read from the monitor's log. */
  private firstAlertAt(): number {
    const titles = ALERT_RULES.filter((r) => r.severity === 'page').map((r) => r.title);
    const from = Math.min(...this.ctx.world.faults.map((f) => f.at), this.startedAt);
    const first = this.ctx.world.logs.find((l) => l.t >= from && l.svc === 'monitor' && l.msg.startsWith('ALERT firing') && titles.some((x) => l.msg.includes(x)));
    return first?.t ?? this.startedAt;
  }

  private lastPagingAt(notBefore: number): number {
    const { logs } = this.ctx.world;
    for (let i = logs.length - 1; i >= 0 && logs[i]!.t >= notBefore; i--) if (logs[i]!.svc === 'monitor' && logs[i]!.msg.startsWith('ALERT resolved')) return logs[i]!.t;
    return notBefore;
  }

  private end(a: Applied, afterS: number): void {
    if (this.over) return;
    this.over = true;
    const { ctx } = this;
    ctx.emit('phase', { phase: 'verify', title: `Recovered ${afterS}s after the change (rehearsal predicted ${a.predictedS ?? '?'}s) and stayed healthy for ${STABLE_S}s`, recovered: true, actualS: afterS, predictedS: a.predictedS });
    this.hooks.finish({
      status: 'resolved',
      reason: 'alerts cleared and stayed clear',
      rootCause: this.cause || 'not stated by the outside agent',
      confidence: 0,
      source: 'none',
      plan: a.plan,
      inEffect: [...this.inEffect],
      rolledBack: [],
      detectedAtT: 0,
      endedAtT: ctx.world.t,
      predictedRecoveryS: a.predictedS,
      actualRecoveryS: afterS,
      leaves: a.leaves,
      attempts: this.n,
    });
  }
}
