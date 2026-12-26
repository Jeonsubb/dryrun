/**
 * The offline planner: a rule table that answers in place of a model.
 *
 * It is used when no provider is configured, when every provider is failing, or
 * when a run has spent its model budget. It reads the same tool results the
 * agents read and returns the same JSON shapes, so the rest of the pipeline
 * (grounding checks, rehearsal, policy gate, verification) runs unchanged.
 *
 * Be clear about what this is: about a dozen hand-written heuristics an on-call
 * engineer would recognise (revert the recent change, quarantine the message
 * that keeps crashing the worker, scale what is over capacity). They were written
 * by people who know which faults the demo environment can produce, so its hit
 * rate says nothing about how a rule table does on incidents it was not written
 * for. It is a fallback, not a baseline.
 */
import { describeAction, type ActionCall } from '../world/actions.js';
import type { AgentInput, Finding, Plan, PostmortemFacts } from './agents.js';
import type { LlmRequest } from './llm/types.js';
import { SPECIALISTS, type Specialist } from './tools.js';

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : {});
const arr = (v: unknown): Rec[] => (Array.isArray(v) ? (v as unknown[]).map(rec) : []);
const num = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));

/** Changes made through Dryrun, by its own agents or by an outside one. */
const isOurs = (actor: string) => actor.startsWith('dryrun');

interface Signals {
  alerts: Rec[];
  services: Rec[];
  endpoints: Rec[];
  patterns: Rec[];
  newErrors: Rec[];
  changes: Rec[];
  config: Rec;
  flags: Rec;
  db: Rec;
  queue: Rec;
  providers: Rec[];
  paymentsClient: Rec;
  certs: Rec[];
}

function signals(obs: Record<string, unknown>): Signals {
  const overview = rec(obs.service_overview);
  const patterns = arr(rec(obs.log_patterns).patterns_by_requests);
  const cfg = rec(obs.get_config);
  const deps = rec(obs.dependency_status);
  return {
    alerts: arr(rec(obs.get_alerts).firing),
    services: arr(overview.services),
    endpoints: arr(overview.endpoints),
    patterns,
    newErrors: patterns.filter((p) => p.level === 'ERROR' && p.also_seen_before_window !== true),
    changes: arr(rec(obs.recent_changes).changes_newest_first),
    config: rec(cfg.config),
    flags: rec(cfg.flags),
    db: rec(obs.db_stats),
    queue: rec(obs.queue_stats),
    providers: arr(deps.payment_providers),
    paymentsClient: rec(deps.payments_client),
    certs: arr(rec(obs.cert_status).certificates),
  };
}

const pct = (v: number) => `${Math.round(v * 1000) / 10}%`;
const short = (s: string, n = 150) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The freshest request rate: right after a step change the 30s average still lags behind. */
const rpsNow = (e: Rec | undefined): number => Math.max(num(e?.rps_5s), num(e?.rps_30s));

function trafficRatio(s: Signals): number {
  let max = 1;
  for (const e of s.endpoints) {
    const before = num(e.rps_usual);
    if (before > 0) max = Math.max(max, rpsNow(e) / before);
  }
  return Math.round(max * 10) / 10;
}

// ---------------------------------------------------------------------------
// triage
// ---------------------------------------------------------------------------

function triage(s: Signals): unknown {
  const ids = s.alerts.map((a) => str(a.evidence).replace('alert:', ''));
  const checkout = s.endpoints.find((e) => e.endpoint === 'checkout');
  const checkoutDown = ids.includes('checkout_availability') && num(checkout?.success_rate_30s, 1) < 0.6;
  const userFacing = ids.some((i) => i.endsWith('_availability') || i.endsWith('_latency'));
  const severity = checkoutDown ? 'sev1' : userFacing ? 'sev2' : 'sev3';
  const impacted = s.endpoints
    .filter((e) => num(e.success_rate_30s, 1) < 0.97 || ids.some((i) => i.startsWith(str(e.endpoint))))
    .map((e) => str(e.endpoint));
  const titles = s.alerts.map((a) => str(a.title)).join('; ');
  return {
    severity,
    summary: titles ? `Firing: ${titles}.` : 'An alert fired and has cleared again.',
    impacted,
    specialists: SPECIALISTS,
    focus: 'Offline planner: no model available, so every specialist checks its own data against the rule table.',
  };
}

// ---------------------------------------------------------------------------
// specialists
// ---------------------------------------------------------------------------

type RawFinding = { claim: string; evidence: string[]; confidence: number };

function investigate(role: Specialist, s: Signals): unknown {
  const findings: RawFinding[] = [];
  const ruledOut: string[] = [];
  const add = (claim: string, evidence: unknown[], confidence: number) =>
    findings.push({ claim, evidence: evidence.map(str).filter(Boolean), confidence });

  if (role === 'logs') {
    for (const p of s.newErrors.slice(0, 4)) {
      add(
        `${str(p.service)} logs a new error: "${short(str(p.example))}" (${num(p.requests_affected)} requests, first seen ${num(p.first_seen_s_ago)}s ago)`,
        [p.evidence],
        0.6,
      );
    }
    for (const p of s.patterns.filter((x) => x.also_seen_before_window === true).slice(0, 2)) {
      ruledOut.push(`${str(p.service)} "${short(str(p.example), 80)}" was already there before the incident`);
    }
  }

  if (role === 'metrics') {
    for (const e of s.endpoints) {
      const ok = num(e.success_rate_30s, 1);
      if (ok < 0.97) add(`${str(e.endpoint)} success rate is ${pct(ok)} over the last 30s`, [e.evidence], 0.7);
      else ruledOut.push(`${str(e.endpoint)} is succeeding (${pct(ok)})`);
      const before = num(e.rps_usual);
      if (before > 0 && rpsNow(e) / before >= 1.5) {
        add(`${str(e.endpoint)} traffic is ${(rpsNow(e) / before).toFixed(1)}x the usual level (${rpsNow(e)} rps, was ${before})`, [e.evidence], 0.7);
      }
    }
    for (const v of s.services) {
      if (v.status !== 'running') add(`${str(v.service)} is ${str(v.status)}`, [v.evidence], 0.5);
      if (num(v.mem_mb) > num(v.mem_limit_mb, 1e9) * 0.8) add(`${str(v.service)} memory is at ${num(v.mem_mb)} of ${num(v.mem_limit_mb)} MB`, [v.evidence], 0.6);
    }
  }

  if (role === 'changes') {
    for (const c of s.changes.filter((x) => !isOurs(str(x.actor)) && x.kind !== 'crash' && num(x.t_ago_s) <= 1800).slice(0, 5)) {
      add(`${str(c.detail)} by ${str(c.actor)}, ${num(c.t_ago_s)}s ago`, [c.evidence], num(c.t_ago_s) <= 300 ? 0.6 : 0.4);
    }
    const crashes = s.changes.filter((x) => x.kind === 'crash');
    if (crashes.length > 0) {
      add(`${str(crashes[0]!.target)} crashed ${crashes.length} time(s) in the last hour: ${str(crashes[0]!.detail)}`, [crashes[0]!.evidence], 0.7);
    }
    if (findings.length === 0) ruledOut.push('no deploy, config push or flag flip in the last 30 minutes');
  }

  if (role === 'datastores') {
    const cpu = rec(s.db.cpu);
    const disk = rec(s.db.disk);
    const pool = rec(s.db.catalog_connection_pool);
    const top = arr(s.db.top_queries_by_total_time)[0];
    if (num(cpu.used_pct_30s) >= 90) add(`database CPU is at ${`${num(cpu.used_pct_30s)}%`}`, [cpu.evidence], 0.7);
    else ruledOut.push(`database CPU is fine (${`${num(cpu.used_pct_30s)}%`})`);
    if (num(disk.used_pct) >= 92) add(`database disk is ${num(disk.used_pct)}% full, ${num(disk.debug_sql_log_gb)} GB of it debug SQL logs`, [disk.evidence], 0.8);
    if (num(pool.size) > 0 && num(pool.checked_out_over_60s) >= num(pool.size) * 0.5) {
      add(`catalog holds ${num(pool.checked_out_over_60s)} of ${num(pool.size)} database connections for over a minute`, [pool.evidence], 0.8);
    }
    if (top && str(top.plan).includes('Seq Scan')) add(`the most expensive query is a sequential scan: ${short(str(top.query), 90)} (${num(top.mean_ms)} ms mean)`, [top.evidence], 0.8);
    const head = arr(s.queue.head_messages).find((m) => num(m.delivery_count) > 0);
    if (head) add(`message ${str(head.id)} at the head of the orders queue was delivered ${num(head.delivery_count)} times and fails with ${str(head.last_error)}`, [s.queue.evidence], 0.85);
    if (num(s.queue.depth) > 400) add(`orders queue depth is ${num(s.queue.depth)}, oldest message ${num(s.queue.oldest_message_age_s)}s old`, [s.queue.evidence], 0.6);
  }

  if (role === 'dependencies') {
    for (const p of s.providers) {
      if (p.provider_status_page !== 'operational') add(`payment provider ${str(p.provider)} reports "${str(p.provider_status_page)}"`, [p.evidence], 0.8);
      if (p.selected === true && num(p.our_success_rate_30s, 1) < 0.9) add(`calls to the ${str(p.provider)} payment provider succeed ${pct(num(p.our_success_rate_30s))} of the time`, [p.evidence], 0.75);
      if (p.selected === true && num(p.our_http_429_rate_30s) > 0.05) {
        add(
          `${pct(num(p.our_http_429_rate_30s))} of calls to ${str(p.provider)} get 429; we send ${num(p.our_call_rps_30s)} rps against a limit of ${num(p.published_rate_limit_rps)} (retries=${str(s.paymentsClient.psp_retries)}, backoff=${str(s.paymentsClient.retry_backoff_ms)}ms)`,
          [p.evidence, s.paymentsClient.evidence],
          0.8,
        );
      }
    }
    for (const c of s.certs) {
      if (c.expired === true) add(`certificate ${str(c.name)} expired ${Math.abs(num(c.expires_in_s))}s ago`, [c.evidence], 0.9);
    }
    if (findings.length === 0) ruledOut.push('payment providers are operational and no certificate has expired');
  }

  return { findings, ruled_out: ruledOut, need: [] };
}

// ---------------------------------------------------------------------------
// diagnosis
// ---------------------------------------------------------------------------

interface Candidate {
  score: number;
  cause: string;
  evidence: string[];
  plans: Plan[];
}

const call = (name: string, args: Record<string, unknown>): ActionCall => ({ name, args });
const one = (rationale: string, ...actions: ActionCall[]): Plan => ({ rationale, actions });

function parseValue(raw: string): string | number | boolean {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw;
}

/** Replicas each service needs for the traffic it is getting, with 25% headroom. */
function capacityPlan(s: Signals): ActionCall[] {
  const rps = (e: string) => rpsNow(s.endpoints.find((x) => x.endpoint === e));
  const demand: Record<string, number> = {
    gateway: rps('browse') + rps('search') + rps('checkout'),
    catalog: rps('browse') + rps('search'),
    checkout: rps('checkout'),
    fulfillment: rps('checkout'),
  };
  const out: ActionCall[] = [];
  for (const v of s.services) {
    const id = str(v.service);
    const replicas = num(v.replicas, 1);
    const perReplica = v.status === 'running' ? num(v.capacity_rps) / replicas : 0;
    if (!(id in demand) || perReplica <= 0) continue;
    const need = Math.min(10, Math.ceil((demand[id]! * 1.25) / perReplica));
    if (need > replicas) out.push(call('scale_service', { service: id, replicas: need }));
  }
  return out;
}

function candidates(s: Signals): Candidate[] {
  const out: Candidate[] = [];
  const pattern = (re: RegExp) => s.newErrors.find((p) => re.test(str(p.example)));
  const ev = (...xs: unknown[]) => xs.map(str).filter(Boolean);
  const svc = (id: string) => s.services.find((v) => v.service === id);
  const recentlyDeployed = (id: string) => num(svc(id)?.deployed_s_ago, 1e9) < 1800;

  for (const c of s.certs.filter((x) => x.expired === true)) {
    out.push({
      score: 0.95,
      cause: `the TLS certificate for ${str(c.name)} has expired, so every connection to it fails the handshake`,
      evidence: ev(c.evidence, pattern(/x509|certificate/)?.evidence),
      plans: [one('issue a new certificate', call('renew_cert', { name: str(c.name) }))],
    });
  }

  const head = arr(s.queue.head_messages).find((m) => num(m.delivery_count) > 0);
  if (head) {
    out.push({
      score: 0.9,
      cause: `message ${str(head.id)} at the head of the orders queue crashes every fulfillment worker that picks it up (${str(head.last_error)}), so the queue is blocked behind it`,
      evidence: ev(s.queue.evidence, pattern(/worker crashed/)?.evidence),
      plans: [one('move the failing message to the dead-letter queue so the rest can drain', call('quarantine_message', { queue: 'orders', message_id: str(head.id) }))],
    });
  }

  const selected = s.providers.find((p) => p.selected === true);
  const other = s.providers.find((p) => p.selected !== true);
  const unauthorized = pattern(/401 invalid_api_key/);
  if (unauthorized) {
    out.push({
      score: 0.9,
      cause: 'the primary payment provider rejects our API key (401 invalid_api_key), so no payment can be authorized',
      evidence: ev(unauthorized.evidence, selected?.evidence),
      plans: [
        one('rotate the rejected key', call('rotate_secret', { name: 'psp_api_key' })),
        ...(other ? [one('route payments to the other provider', call('set_flag', { flag: 'psp_provider', value: str(other.provider) }))] : []),
      ],
    });
  }

  if (s.providers.length > 0 && s.providers.every((p) => p.provider_status_page === 'major outage')) {
    out.push({
      score: 0.92,
      cause: 'both payment providers report a major outage; nothing on our side can bring payments back',
      evidence: ev(...s.providers.map((p) => p.evidence)),
      plans: [one('stopgap: keep accepting orders and capture the payment later', call('set_flag', { flag: 'checkout_degraded_mode', value: true }))],
    });
  } else if (selected && (selected.provider_status_page !== 'operational' || num(selected.our_http_429_rate_30s) > 0.05)) {
    const retries = num(s.paymentsClient.psp_retries, 1);
    const backoff = num(s.paymentsClient.retry_backoff_ms, 200);
    const plans: Plan[] = [];
    if (other && other.provider_status_page === 'operational') {
      plans.push(one('route payments to the healthy provider', call('set_flag', { flag: 'psp_provider', value: str(other.provider) })));
    }
    if (retries > 1 || backoff < 150) {
      plans.push(
        one(
          'stop our own retries from flooding the provider',
          call('set_config', { service: 'payments', key: 'psp_retries', value: 1 }),
          call('set_config', { service: 'payments', key: 'retry_backoff_ms', value: 200 }),
        ),
      );
    }
    out.push({
      score: 0.85,
      cause: `the ${str(selected.provider)} payment provider reports "${str(selected.provider_status_page)}", and with ${retries} retries at ${backoff}ms backoff our own retries turn that into rate limiting (429 on ${pct(num(selected.our_http_429_rate_30s))} of calls)`,
      evidence: ev(selected.evidence, s.paymentsClient.evidence, pattern(/429 rate_limited/)?.evidence),
      plans,
    });
  }

  const disk = rec(s.db.disk);
  if (num(disk.used_pct) >= 95) {
    const actions = [call('purge_logs', { target: 'db' })];
    if (s.flags.debug_sql_logging === true) actions.unshift(call('set_flag', { flag: 'debug_sql_logging', value: false }));
    out.push({
      score: 0.9,
      cause: `the database volume is ${num(disk.used_pct)}% full, ${num(disk.debug_sql_log_gb)} GB of it debug SQL logs, so every write fails with "No space left on device"`,
      evidence: ev(disk.evidence, pattern(/No space left/)?.evidence),
      plans: [one('stop the debug logging and free the space it used', ...actions)],
    });
  }

  const top = arr(s.db.top_queries_by_total_time)[0];
  const cpu = rec(s.db.cpu);
  if (top && str(top.plan).includes('Seq Scan') && num(cpu.used_pct_30s) >= 85) {
    const plans: Plan[] = [];
    if (s.flags.search_v2 === true) plans.push(one('turn the new search path off', call('set_flag', { flag: 'search_v2', value: false })));
    plans.push(one('give the new search path the index it needs', call('create_index', { index: 'products_description_trgm_idx' })));
    out.push({
      score: 0.85,
      cause: `search runs a sequential scan over the products table (flag search_v2), which saturates the database CPU (${`${num(cpu.used_pct_30s)}%`}) and slows everything behind it`,
      evidence: ev(top.evidence, cpu.evidence),
      plans,
    });
  }

  const pool = rec(s.db.catalog_connection_pool);
  const poolErr = pattern(/PoolTimeoutError/);
  // Pool timeouts alone also happen when the database is slow; a leak shows as connections that never come back.
  if (num(pool.size) > 0 && num(pool.checked_out_over_60s) >= num(pool.size) * 0.5) {
    const plans: Plan[] = [];
    if (recentlyDeployed('catalog')) plans.push(one('go back to the release that returned its connections', call('rollback_deploy', { service: 'catalog' })));
    plans.push(one('a restart releases the connections', call('restart_service', { service: 'catalog' })));
    out.push({
      score: 0.8,
      cause: `catalog ${str(svc('catalog')?.version)} holds database connections without returning them (${num(pool.checked_out_over_60s)} of ${num(pool.size)} checked out for over a minute), so requests cannot get a connection`,
      evidence: ev(pool.evidence, poolErr?.evidence),
      plans,
    });
  }

  const crash = s.changes.find((c) => c.kind === 'crash');
  const oom = pattern(/OOMKilled/);
  if (crash || oom) {
    const id = str(crash?.target ?? oom?.service);
    const plans: Plan[] = [];
    if (recentlyDeployed(id)) plans.push(one('go back to the release that did not leak', call('rollback_deploy', { service: id })));
    plans.push(one('a restart frees the memory', call('restart_service', { service: id })));
    out.push({
      score: 0.8,
      cause: `${id} ${str(svc(id)?.version)} grows in memory until it is OOM-killed, and every kill is a short outage`,
      evidence: ev(crash?.evidence, oom?.evidence),
      plans,
    });
  }

  for (const v of s.services.filter((x) => num(x.deployed_s_ago, 1e9) < 1800)) {
    const id = str(v.service);
    const failing = s.newErrors.find((p) => p.service === id && !/at capacity|no ready replicas/.test(str(p.example)));
    out.push({
      score: failing ? 0.75 : 0.3,
      cause: failing
        ? `${id} ${str(v.version)} was deployed ${num(v.deployed_s_ago)}s ago and fails with "${short(str(failing.example), 110)}"`
        : `${id} ${str(v.version)} was deployed ${num(v.deployed_s_ago)}s ago`,
      evidence: ev(v.evidence, failing?.evidence),
      plans: [one('roll the release back', call('rollback_deploy', { service: id }))],
    });
  }

  for (const c of s.changes.filter((x) => !isOurs(str(x.actor)) && num(x.t_ago_s) <= 1800)) {
    const cfg = /^(\w+)\.(\w+): (.+) -> (.+)$/.exec(str(c.detail));
    const flag = /^flag (\w+): (\S+) -> (\S+)$/.exec(str(c.detail));
    const fresh = num(c.t_ago_s) <= 300 ? 0.15 : 0;
    if (c.kind === 'config' && cfg) {
      out.push({
        score: 0.6 + fresh,
        cause: `${cfg[1]}.${cfg[2]} was changed from ${cfg[3]} to ${cfg[4]} ${num(c.t_ago_s)}s ago`,
        evidence: ev(c.evidence),
        plans: [one('put the previous value back', call('set_config', { service: cfg[1]!, key: cfg[2]!, value: parseValue(cfg[3]!) }))],
      });
    } else if (c.kind === 'flag' && flag) {
      out.push({
        score: 0.5 + fresh,
        cause: `flag ${flag[1]} was switched from ${flag[2]} to ${flag[3]} ${num(c.t_ago_s)}s ago`,
        evidence: ev(c.evidence),
        plans: [one('switch the flag back', call('set_flag', { flag: flag[1]!, value: parseValue(flag[2]!) }))],
      });
    }
  }

  const ratio = trafficRatio(s);
  const overloaded = s.newErrors.filter((p) => /at capacity|upstream overflow/.test(str(p.example)));
  const scale = capacityPlan(s);
  const notReady = s.services.filter((v) => num(v.ready_replicas_pct, 100) < 60);
  if (scale.length > 0 && (ratio >= 1.5 || overloaded.length > 0)) {
    const names = scale.map((c) => str(c.args.service));
    out.push({
      score: ratio >= 1.5 || notReady.length > 0 ? 0.8 : 0.5,
      cause:
        ratio < 1.5 && notReady.length > 0
          ? `only ${num(notReady[0]!.ready_replicas_pct)}% of the ${str(notReady[0]!.service)} replicas pass their readiness check, which leaves it short of capacity at normal traffic`
          : `traffic is ${ratio}x what it usually is and ${names.join(', ')} ${names.length > 1 ? 'do' : 'does'} not have the capacity for it`,
      evidence: ev(...overloaded.map((p) => p.evidence), ...s.endpoints.map((e) => e.evidence)),
      plans: [
        one('add the replicas each service needs for the current traffic', ...scale.slice(0, 5)),
        ...scale.slice(0, 3).map((c) => one(`scale ${str(c.args.service)} alone`, c)),
      ],
    });
  }

  for (const p of s.newErrors.slice(0, 2)) {
    const id = str(p.service);
    if (svc(id)) out.push({ score: 0.15, cause: `${id} is failing: "${short(str(p.example), 110)}"`, evidence: ev(p.evidence), plans: [one('last resort: restart', call('restart_service', { service: id }))] });
  }

  return out.sort((a, b) => b.score - a.score);
}

export function planText(p: { actions: ActionCall[] }): string {
  return p.actions.map(describeAction).join(' + ');
}

function allPlans(cands: Candidate[]): Plan[] {
  const seen = new Set<string>();
  const out: Plan[] = [];
  for (const c of cands) {
    for (const p of c.plans) {
      const k = planText(p);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(p);
    }
  }
  return out;
}

function diagnose(s: Signals): unknown {
  const cands = candidates(s);
  const top = cands[0];
  if (!top) {
    return {
      root_cause: 'the rule table matches nothing in the data that was collected',
      confidence: 0.05,
      evidence: [],
      alternatives: [],
      plans: [one('stopgap while a human looks', call('set_flag', { flag: 'checkout_degraded_mode', value: true }))],
    };
  }
  return {
    root_cause: top.cause,
    confidence: top.score,
    evidence: top.evidence,
    alternatives: cands.slice(1, 3).map((c) => ({ cause: c.cause, why_less_likely: `the rule that matched it scores ${c.score.toFixed(2)} against ${top.score.toFixed(2)}` })),
    plans: allPlans(cands).slice(0, 6),
  };
}

function refine(s: Signals, tried: string[], rootCause: string): unknown {
  const done = new Set(tried);
  const rest = allPlans(candidates(s)).filter((p) => !done.has(planText(p)));
  const stopgap = one('stopgap: keep accepting orders while a human looks', call('set_flag', { flag: 'checkout_degraded_mode', value: true }));
  if (s.alerts.some((a) => str(a.evidence).includes('checkout')) && !done.has(planText(stopgap)) && !rest.some((p) => planText(p) === planText(stopgap))) rest.push(stopgap);
  return {
    analysis:
      rest.length > 0
        ? 'Offline planner: there is no model to reason about the rehearsal results, so it lists the candidates from the rule table that have not been rehearsed yet.'
        : 'Offline planner: every candidate in the rule table has been rehearsed and none fixed the incident. A human is needed.',
    root_cause: rootCause,
    plans: rest.slice(0, 4),
  };
}

function postmortem(f: PostmortemFacts): unknown {
  const s = (n: number | null) => (n === null ? 'not measured' : `${Math.round(n)}s`);
  const outcome =
    f.status === 'resolved'
      ? 'The incident is resolved.'
      : f.status === 'contained'
        ? 'The incident is contained with a stopgap and needs a human to finish it.'
        : f.status === 'recommended'
          ? 'Dryrun was in observe mode and only recommended the plan.'
          : 'Dryrun could not resolve the incident and handed it to a human.';
  return {
    title: `${f.alerts[0] ?? 'Incident'}: ${short(f.root_cause, 90)}`,
    summary: `${f.alerts.join('; ') || 'An alert'} fired. Root cause: ${f.root_cause}. ${outcome}`,
    impact: `Alerts were firing for about ${s(f.actual_recovery_s)} after detection.`,
    root_cause: f.root_cause,
    resolution: f.plan.length > 0 ? `${f.plan.join(' + ')}. ${f.why_this_plan}` : 'No plan was applied.',
    timeline: f.timeline.map((t) => ({ at: `+${Math.round(t.at_s)}s`, event: t.event })),
    follow_ups: [
      ...(f.containment ? ['Remove the stopgap once the outside dependency is back, and reconcile the payments captured late.'] : []),
      ...(f.left_broken ? [`Repair ${f.left_broken}. The plan only went around it.`] : []),
      'Add a regression check for this failure mode to the release pipeline.',
      'This review was written by the offline template because no model was available; have a person read it.',
    ],
  };
}

/** Answers a model request from the structured input it was rendered from. */
export function offlinePlanner(req: LlmRequest): string {
  const input = req.input as AgentInput;
  const s = signals(input.observations ?? {});
  switch (req.task) {
    case 'triage':
      return JSON.stringify(triage(s));
    case 'investigate':
      return JSON.stringify(investigate(input.role ?? 'logs', s));
    case 'diagnose':
      return JSON.stringify(diagnose(s));
    case 'refine':
      return JSON.stringify(refine(s, input.tried ?? [], input.diagnosis?.root_cause ?? ''));
    case 'postmortem':
      return JSON.stringify(postmortem(input.facts as PostmortemFacts));
  }
}

export type { Finding };
