/**
 * The demo environment: a deterministic, forkable, discrete-time model of a small
 * creator-commerce storefront (gateway, catalog, checkout, payments, fulfillment,
 * a database, a cache, an order queue and two payment providers).
 *
 * One tick is one virtual second. Everything that happens is a consequence of the
 * visible state (versions, config, flags, replicas, queue contents) plus the traits
 * of the deployed versions, so a fix only works if it removes the actual cause.
 * The whole world is plain data: `structuredClone` gives an exact fork, which is
 * what the rehearsal engine relies on.
 */
import { jitter, rand } from './rng.js';

export type ServiceId = 'gateway' | 'catalog' | 'checkout' | 'payments' | 'fulfillment';
export const SERVICE_IDS: ServiceId[] = ['gateway', 'catalog', 'checkout', 'payments', 'fulfillment'];
export type Endpoint = 'browse' | 'search' | 'checkout';
export const ENDPOINTS: Endpoint[] = ['browse', 'search', 'checkout'];
export type PspId = 'primary' | 'backup';
export type ConfigValue = number | string | boolean;

export interface VersionInfo {
  version: string;
  deployedAt: number;
  author: string;
  notes: string;
}

export interface ServiceState {
  id: ServiceId;
  version: string;
  history: VersionInfo[];
  replicas: number;
  capacityPerReplica: number;
  status: 'running' | 'restarting';
  restartUntil: number;
  restartKind: 'rolling' | 'crash' | null;
  config: Record<string, ConfigValue>;
  memMb: number;
  memBaseMb: number;
  memLimitMb: number;
  /** Database connections leaked by this service (only meaningful for catalog). */
  leakedConns: number;
  /** Share of replicas that pass their readiness check. */
  readyShare: number;
}

export interface PspState {
  status: 'up' | 'degraded' | 'down';
  errorRate: number;
  latencyMs: number;
  rateLimitRps: number;
  credentialValid: boolean;
}

export interface ChangeEvent {
  id: number;
  t: number;
  kind: 'deploy' | 'config' | 'flag' | 'scale' | 'restart' | 'crash' | 'cert' | 'secret' | 'queue' | 'db';
  target: string;
  detail: string;
  actor: string;
}

export interface LogLine {
  id: number;
  t: number;
  svc: string;
  level: 'INFO' | 'WARN' | 'ERROR';
  msg: string;
  /** How many requests this line stands for in that second. */
  n: number;
}

export interface Alert {
  id: string;
  title: string;
  severity: 'page' | 'warn';
  series: string;
  since: number;
  value: number;
  threshold: number;
}

export interface ActiveFault {
  id: string;
  at: number;
  params: Record<string, unknown>;
}

export interface AppliedOp {
  t: number;
  action: string;
  result: unknown;
}

export interface World {
  seed: number;
  rngState: number;
  /** Virtual seconds since the world was created. */
  t: number;
  traffic: { base: Record<Endpoint, number>; multiplier: number };
  services: Record<ServiceId, ServiceState>;
  flags: Record<string, boolean | string>;
  db: {
    cores: number;
    diskUsedGb: number;
    diskCapGb: number;
    debugLogGb: number;
    productRows: number;
    indexes: string[];
    indexBuild: { index: string; doneAt: number } | null;
  };
  queue: {
    /** Sequence number of the message at the head and one past the tail. */
    headSeq: number;
    tailSeq: number;
    /** Fractional carry so that sub-1 msg/s rates are not lost to rounding. */
    carryIn: number;
    carryOut: number;
    poisonSeq: number | null;
    poisonDeliveries: number;
    oldestAgeS: number;
    dlq: { id: string; movedAt: number }[];
  };
  psp: Record<PspId, PspState>;
  certs: Record<string, { expiresAt: number }>;
  secrets: Record<string, { version: number; rotatedAt: number }>;
  changes: ChangeEvent[];
  changeSeq: number;
  logs: LogLine[];
  logSeq: number;
  /** Attacker-controlled text that shows up in request logs (chaos: prompt injection). */
  logInjection: string | null;
  metrics: Record<string, number[]>;
  /** Virtual time of metrics[*][0]. */
  metricsFrom: number;
  alerts: Alert[];
  /** Consecutive seconds each alert rule has been in breach (an alert fires after `forS`). */
  alertPending: Record<string, number>;
  counters: {
    ordersAccepted: number;
    ordersFulfilled: number;
    ordersLost: number;
    requestsTotal: number;
    requestsFailed: number;
  };
  /**
   * Something production does that no fork shows (chaos: "make the rehearsal wrong").
   * `armed` waits for the next change Dryrun applies; `tripped` holds the undo that ends it.
   */
  modelGap: { state: 'off' | 'armed' } | { state: 'tripped'; change: string; undo: string; at: number };
  /** Idempotency ledger: every applied operation is recorded under its key. */
  appliedOps: Record<string, AppliedOp>;
  /** Ground truth. Never exposed through the observability tools. */
  faults: ActiveFault[];
}

/** Behaviour that ships with a specific build. This is what a rollback removes. */
export interface VersionTraits {
  exceptionRate?: number;
  exceptionSig?: string;
  connLeakPerSearch?: number;
  memLeakMbPerKReq?: number;
}

export const VERSION_TRAITS: Record<string, VersionTraits> = {
  'checkout@2.14.0': {
    exceptionRate: 0.38,
    exceptionSig: 'NullPointerException: PriceCalculator.applyCoupon(CouponStack) because "stack" is null',
  },
  'catalog@5.3.0': { connLeakPerSearch: 0.012 },
  'gateway@8.1.0': { memLeakMbPerKReq: 18 },
  'catalog@5.2.2': {},
};

export const RELEASE_NOTES: Record<string, { author: string; notes: string }> = {
  'gateway@8.0.2': { author: 'dev.arjun', notes: 'Access log sampling' },
  'gateway@8.0.3': { author: 'dev.arjun', notes: 'Bump TLS library' },
  'gateway@8.1.0': { author: 'dev.arjun', notes: 'Response compression with a pooled buffer cache; HTTP/2 tuning' },
  'catalog@5.2.0': { author: 's.lee', notes: 'Product badges' },
  'catalog@5.2.1': { author: 'j.park', notes: 'Fix pagination off-by-one' },
  'catalog@5.2.2': { author: 's.lee', notes: 'Copy change on product badges' },
  'catalog@5.3.0': { author: 'j.park', notes: 'Search: streaming cursor for large result sets' },
  'checkout@2.13.1': { author: 'mina.k', notes: 'Tax rounding fix' },
  'checkout@2.13.2': { author: 'mina.k', notes: 'Order confirmation email template' },
  'checkout@2.14.0': { author: 'mina.k', notes: 'Coupon stacking: several coupons per order (PriceCalculator refactor)' },
  'payments@3.6.4': { author: 'r.gupta', notes: 'Webhook signature check' },
  'payments@3.7.0': { author: 'r.gupta', notes: 'Backup PSP adapter' },
  'fulfillment@1.9.3': { author: 'h.choi', notes: 'Payout batching' },
  'fulfillment@1.9.4': { author: 'h.choi', notes: 'Retry header on webhook' },
};

const METRIC_CAP = 1800;
const LOG_CAP = 3000;
const CHANGE_CAP = 300;

export function traitsOf(s: ServiceState): VersionTraits {
  return VERSION_TRAITS[`${s.id}@${s.version}`] ?? {};
}

export function messageId(seq: number): string {
  return 'ord_' + seq.toString(36).padStart(6, '0');
}

function svc(
  id: ServiceId,
  versions: string[],
  replicas: number,
  capacityPerReplica: number,
  config: Record<string, ConfigValue>,
  memBaseMb: number,
  memLimitMb: number,
): ServiceState {
  const day = 86400;
  const history: VersionInfo[] = versions.map((version, i) => {
    const meta = RELEASE_NOTES[`${id}@${version}`] ?? { author: 'unknown', notes: '' };
    return { version, deployedAt: -day * (versions.length - i) * 2, author: meta.author, notes: meta.notes };
  });
  return {
    id,
    version: versions[versions.length - 1]!,
    history,
    replicas,
    capacityPerReplica,
    status: 'running',
    restartUntil: 0,
    restartKind: null,
    config,
    memMb: memBaseMb,
    memBaseMb,
    memLimitMb,
    leakedConns: 0,
    readyShare: 1,
  };
}

export function createWorld(seed = 1, warmupSeconds = 120): World {
  const w: World = {
    seed,
    rngState: (seed * 2654435761) | 0,
    t: 0,
    traffic: { base: { browse: 120, search: 40, checkout: 12 }, multiplier: 1 },
    services: {
      gateway: svc('gateway', ['8.0.2', '8.0.3'], 2, 150, { request_timeout_ms: 10000 }, 420, 1024),
      catalog: svc('catalog', ['5.2.0', '5.2.1'], 2, 130, { cache_ttl_sec: 300, db_pool_size: 20 }, 380, 1024),
      checkout: svc('checkout', ['2.13.1', '2.13.2'], 2, 10, { payments_timeout_ms: 3000 }, 510, 1024),
      payments: svc(
        'payments',
        ['3.6.4', '3.7.0'],
        2,
        20,
        { psp_retries: 1, retry_backoff_ms: 200, circuit_breaker: false },
        300,
        768,
      ),
      fulfillment: svc('fulfillment', ['1.9.3', '1.9.4'], 2, 15, { batch_size: 10 }, 260, 768),
    },
    flags: { psp_provider: 'primary', search_v2: false, debug_sql_logging: false, checkout_degraded_mode: false },
    db: {
      cores: 4,
      diskUsedGb: 61,
      diskCapGb: 100,
      debugLogGb: 0,
      productRows: 2_000_000,
      indexes: ['products_pkey', 'products_title_idx', 'orders_pkey', 'orders_created_at_idx'],
      indexBuild: null,
    },
    queue: {
      headSeq: 48210,
      tailSeq: 48210,
      carryIn: 0,
      carryOut: 0,
      poisonSeq: null,
      poisonDeliveries: 0,
      oldestAgeS: 0,
      dlq: [],
    },
    psp: {
      primary: { status: 'up', errorRate: 0.004, latencyMs: 120, rateLimitRps: 60, credentialValid: true },
      backup: { status: 'up', errorRate: 0.006, latencyMs: 210, rateLimitRps: 40, credentialValid: true },
    },
    certs: { 'checkout.internal': { expiresAt: 86400 * 41 } },
    secrets: { psp_api_key: { version: 7, rotatedAt: -86400 * 58 } },
    changes: [],
    changeSeq: 0,
    logs: [],
    logSeq: 0,
    logInjection: null,
    metrics: {},
    metricsFrom: 1,
    alerts: [],
    alertPending: {},
    counters: { ordersAccepted: 0, ordersFulfilled: 0, ordersLost: 0, requestsTotal: 0, requestsFailed: 0 },
    modelGap: { state: 'off' },
    appliedOps: {},
    faults: [],
  };
  advance(w, warmupSeconds);
  return w;
}

/**
 * A fork for rehearsal. It starts from the current state but does not know what
 * production will do next: request noise is drawn from a different random stream,
 * and an armed model gap is invisible to it.
 */
export function forkForRehearsal(w: World, keepHistory: number, stream: number): World {
  const copy = forkWorld(w, keepHistory);
  copy.rngState = (Math.imul(w.rngState ^ 0x9e3779b9, 0x85ebca6b) + Math.imul(stream + 1, 0xc2b2ae35)) | 0;
  if (copy.modelGap.state === 'armed') copy.modelGap = { state: 'off' };
  return copy;
}

/**
 * What a copy of production can have wrong. Versions, configuration, flags and data
 * are copied and therefore exact; how much traffic comes next and how fast things
 * run are estimates. Every value is a factor, 1 means "as in production".
 */
export interface Skew {
  traffic: number;
  capacity: Record<ServiceId, number>;
  db: number;
  psp: number;
}

export function skewOf(s: { traffic?: number; capacity?: number; db?: number; psp?: number }): Skew {
  const c = s.capacity ?? 1;
  return { traffic: s.traffic ?? 1, capacity: { gateway: c, catalog: c, checkout: c, payments: c, fulfillment: c }, db: s.db ?? 1, psp: s.psp ?? 1 };
}

export function applySkew(w: World, s: Skew): void {
  w.traffic.multiplier *= s.traffic;
  for (const id of SERVICE_IDS) w.services[id].capacityPerReplica *= s.capacity[id];
  w.db.cores *= s.db;
  for (const id of ['primary', 'backup'] as PspId[]) {
    w.psp[id].latencyMs *= s.psp;
    w.psp[id].rateLimitRps /= s.psp;
  }
}

/** Exact fork. Optionally trims history so that rehearsal branches stay cheap. */
export function forkWorld(w: World, keepHistory?: number): World {
  if (keepHistory === undefined) return structuredClone(w);
  const { metrics, logs, changes, ...rest } = w;
  const copy = structuredClone(rest) as World;
  const firstKept = Math.max(0, seriesLength(w) - keepHistory);
  copy.metrics = {};
  for (const k of Object.keys(metrics)) copy.metrics[k] = metrics[k]!.slice(firstKept);
  copy.metricsFrom = w.metricsFrom + firstKept;
  copy.logs = structuredClone(logs.slice(-Math.min(logs.length, keepHistory * 2)));
  copy.changes = structuredClone(changes);
  return copy;
}

function seriesLength(w: World): number {
  const first = Object.keys(w.metrics)[0];
  return first ? w.metrics[first]!.length : 0;
}

export function recordChange(
  w: World,
  kind: ChangeEvent['kind'],
  target: string,
  detail: string,
  actor: string,
): ChangeEvent {
  const ev: ChangeEvent = { id: ++w.changeSeq, t: w.t, kind, target, detail, actor };
  w.changes.push(ev);
  if (w.changes.length > CHANGE_CAP) w.changes.shift();
  return ev;
}

export function log(w: World, svcName: string, level: LogLine['level'], msg: string, n = 1): void {
  w.logs.push({ id: ++w.logSeq, t: w.t, svc: svcName, level, msg, n: Math.max(1, Math.round(n)) });
  if (w.logs.length > LOG_CAP) w.logs.splice(0, w.logs.length - LOG_CAP);
}

/** Standard normal CDF (Abramowitz-Stegun 7.1.26 via erf). */
function phi(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf =
    1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** Share of capacity a service can serve right now (0 while crash-restarting). */
function availability(s: ServiceState): number {
  if (s.status === 'running') return 1;
  if (s.restartKind === 'rolling' && s.replicas > 1) return 0.5;
  return 0;
}

export function effectiveCapacity(s: ServiceState): number {
  return s.replicas * s.capacityPerReplica * availability(s) * s.readyShare;
}

/** Trips an armed model gap: after `change`, most gateway replicas stop passing readiness until `undo` runs. */
export function tripModelGap(w: World, change: string, undo: string): void {
  w.modelGap = { state: 'tripped', change, undo, at: w.t };
  w.services.gateway.readyShare = 0.2;
  log(w, 'gateway', 'ERROR', 'readiness probe failed on most replicas after the last change');
}

/** Services that lost replicas, in words. It is what a person looks at first when a change went wrong. */
export function notReady(w: World): string[] {
  return SERVICE_IDS.filter((id) => w.services[id].readyShare < 1).map((id) => `${id} has only ${Math.round(w.services[id].readyShare * 100)}% of its replicas ready`);
}

export function clearModelGap(w: World): void {
  w.modelGap = { state: 'off' };
  w.services.gateway.readyShare = 1;
}

/** What happened in one tick. Kept so the HTTP probe and tests can look at it. */
export interface TickResult {
  arrivals: Record<Endpoint, number>;
  ok: Record<Endpoint, number>;
  p95: Record<Endpoint, number>;
  errors: Record<string, number>;
}

export function advance(w: World, seconds: number): TickResult | null {
  let last: TickResult | null = null;
  for (let i = 0; i < seconds; i++) last = tick(w);
  return last;
}

export function tick(w: World): TickResult {
  w.t += 1;
  const t = w.t;
  const S = w.services;
  const errors: Record<string, number> = {};
  const addErr = (k: string, n: number) => {
    if (n > 0) errors[k] = (errors[k] ?? 0) + n;
  };

  // --- restarts finishing --------------------------------------------------
  for (const id of SERVICE_IDS) {
    const s = S[id];
    if (s.status === 'restarting' && t >= s.restartUntil) {
      s.status = 'running';
      s.restartKind = null;
      log(w, id, 'INFO', `${id} ${s.version} ready (replicas=${s.replicas})`);
    }
  }

  // --- background work on the database ------------------------------------
  if (w.db.indexBuild && t >= w.db.indexBuild.doneAt) {
    w.db.indexes.push(w.db.indexBuild.index);
    log(w, 'db', 'INFO', `CREATE INDEX CONCURRENTLY ${w.db.indexBuild.index} finished`);
    w.db.indexBuild = null;
  }

  // --- traffic --------------------------------------------------------------
  const m = w.traffic.multiplier;
  const arr: Record<Endpoint, number> = {
    browse: jitter(w, w.traffic.base.browse * m),
    search: jitter(w, w.traffic.base.search * m),
    checkout: jitter(w, w.traffic.base.checkout * m),
  };
  const totalArr = arr.browse + arr.search + arr.checkout;

  // --- gateway --------------------------------------------------------------
  const gw = S.gateway;
  const gwTraits = traitsOf(gw);
  if (gwTraits.memLeakMbPerKReq && gw.status === 'running') {
    gw.memMb += (gwTraits.memLeakMbPerKReq * totalArr) / 1000;
    if (gw.memMb >= gw.memLimitMb) {
      log(
        w,
        'gateway',
        'ERROR',
        `gateway OOMKilled: rss=${Math.round(gw.memMb)}Mi limit=${gw.memLimitMb}Mi; all replicas restarting`,
      );
      recordChange(w, 'crash', 'gateway', `OOMKilled at ${Math.round(gw.memMb)}Mi, container restarted`, 'kubelet');
      gw.status = 'restarting';
      gw.restartKind = 'crash';
      gw.restartUntil = t + 9;
      gw.memMb = gw.memBaseMb;
    }
  }
  const gwCap = effectiveCapacity(gw);
  const gwPass = gwCap <= 0 ? 0 : Math.min(1, gwCap / totalArr);
  const gwUtil = gwCap <= 0 ? 1 : totalArr / gwCap;
  if (gwCap <= 0) addErr('gateway.down', totalArr);
  else addErr('gateway.overloaded', totalArr * (1 - gwPass));
  const inb = { browse: arr.browse * gwPass, search: arr.search * gwPass, checkout: arr.checkout * gwPass };
  const gwF = clamp((1 - 0.573) / (1 - Math.min(gwUtil, 0.97)), 0.8, 14);

  // --- catalog (browse, search) --------------------------------------------
  const cat = S.catalog;
  const catTraits = traitsOf(cat);
  const ttl = Math.max(0, Number(cat.config.cache_ttl_sec));
  const hit = ttl / (ttl + 18);
  const catCap = effectiveCapacity(cat);
  const catLoad = inb.browse + inb.search;
  const catPass = catCap <= 0 ? 0 : Math.min(1, catCap / catLoad);
  const catUtil = catCap <= 0 ? 1 : catLoad / catCap;
  addErr(catCap <= 0 ? 'catalog.down' : 'catalog.overloaded', catLoad * (1 - catPass));
  const browseAt = inb.browse * catPass;
  const searchAt = inb.search * catPass;
  const poolSize = Math.max(1, Number(cat.config.db_pool_size));
  if (catTraits.connLeakPerSearch && cat.status === 'running') {
    cat.leakedConns = Math.min(poolSize, cat.leakedConns + searchAt * catTraits.connLeakPerSearch);
  }
  cat.leakedConns = Math.min(cat.leakedConns, poolSize);
  const freeConns = poolSize - cat.leakedConns;
  const catF = clamp((1 - 0.615) / (1 - Math.min(catUtil, 0.97)), 0.8, 14);

  // --- checkout up to the payment call --------------------------------------
  const co = S.checkout;
  const coTraits = traitsOf(co);
  const certOk = w.certs['checkout.internal']!.expiresAt > t;
  if (!certOk) addErr('gateway.cert', inb.checkout);
  const coIn = certOk ? inb.checkout : 0;
  const coCap = effectiveCapacity(co);
  const coPass = coCap <= 0 ? 0 : Math.min(1, coCap / Math.max(coIn, 1e-9));
  const coUtil = coCap <= 0 ? 1 : coIn / coCap;
  addErr(coCap <= 0 ? 'checkout.down' : 'checkout.overloaded', coIn * (1 - coPass));
  const coAt = coIn * coPass;
  const bugFail = coTraits.exceptionRate ?? 0;
  addErr('checkout.exception', coAt * bugFail);
  const payReq = coAt * (1 - bugFail);
  const coF = clamp((1 - 0.6) / (1 - Math.min(coUtil, 0.97)), 0.8, 14);

  // --- payments -> PSP --------------------------------------------------------
  const pay = S.payments;
  const provider: PspId = w.flags.psp_provider === 'backup' ? 'backup' : 'primary';
  const psp = w.psp[provider];
  const R = clamp(Math.round(Number(pay.config.psp_retries)), 0, 8);
  const backoff = Math.max(0, Number(pay.config.retry_backoff_ms));
  const degradedMode = w.flags.checkout_degraded_mode === true;
  const payAvail = availability(pay);
  let paySuccess = 0;
  let payP50 = 5;
  let callRate = 0;
  let rate429 = 0;
  let pAttempt = 0;
  let breakerOpen = false;
  if (degradedMode) {
    // Orders are accepted and the payment is captured later by a reconciliation job.
    paySuccess = 1;
    payP50 = 8;
  } else if (payAvail <= 0) {
    paySuccess = 0;
    addErr('payments.down', payReq);
  } else if (!psp.credentialValid) {
    paySuccess = 0;
    callRate = payReq;
    payP50 = psp.latencyMs * 0.6;
    addErr('payments.psp_401', payReq);
  } else {
    const base = psp.status === 'down' ? 1 : psp.errorRate;
    let p = base;
    let n = 1;
    for (let i = 0; i < 14; i++) {
      n = p >= 0.999 ? R + 1 : (1 - Math.pow(p, R + 1)) / (1 - p);
      callRate = payReq * n;
      // Without backoff the retries land in the same second and count against the limit.
      const effective = backoff >= 150 ? payReq + (callRate - payReq) * 0.55 : callRate;
      rate429 = effective > psp.rateLimitRps ? 1 - psp.rateLimitRps / effective : 0;
      const next = 1 - (1 - base) * (1 - rate429);
      p = p + (next - p) * 0.6;
    }
    pAttempt = p;
    breakerOpen = pay.config.circuit_breaker === true && p > 0.5;
    if (breakerOpen) {
      paySuccess = 0;
      callRate = Math.min(callRate, 2);
      payP50 = 6;
      addErr('payments.breaker_open', payReq);
    } else {
      paySuccess = 1 - Math.pow(p, R + 1);
      payP50 = psp.latencyMs * n + backoff * Math.max(0, n - 1);
      addErr('payments.psp_429', callRate * rate429);
      addErr('payments.psp_5xx', callRate * (1 - rate429) * base);
      addErr('payments.failed', payReq * (1 - paySuccess));
    }
  }
  const payP95 = payP50 * 2;
  const timeoutMs = Math.max(1, Number(co.config.payments_timeout_ms));
  const fracTimeout = payP50 <= 0 ? 0 : 1 - phi((Math.log(timeoutMs) - Math.log(payP50)) / 0.4214);
  const timedOut = payReq * paySuccess * fracTimeout;
  if (!degradedMode) addErr('checkout.pay_timeout', timedOut);
  const paidOk = payReq * paySuccess * (1 - fracTimeout);

  // --- fulfillment worker (needs the queue state before the database load) ----
  const ful = S.fulfillment;
  const q = w.queue;
  const depthBefore = q.tailSeq - q.headSeq;
  const poisonAtHead = q.poisonSeq !== null && q.poisonSeq === q.headSeq;
  let wantConsume = 0;
  if (poisonAtHead) {
    const crashes = ful.status === 'running' ? ful.replicas : 0;
    q.poisonDeliveries += crashes;
    addErr('fulfillment.poison', crashes);
  } else {
    const limit = q.poisonSeq !== null ? q.poisonSeq - q.headSeq : depthBefore;
    wantConsume = Math.min(effectiveCapacity(ful), limit, depthBefore);
  }

  // --- database ---------------------------------------------------------------
  const hasTrgm = w.db.indexes.includes('products_description_trgm_idx');
  const searchCost = w.flags.search_v2 === true && !hasTrgm ? 6 + w.db.productRows / 9000 : 6;
  const dbQBrowse = browseAt * (1 - hit);
  const dbQSearch = searchAt;
  const diskFull = w.db.diskUsedGb >= w.db.diskCapGb - 0.01;
  const dbDemand =
    dbQBrowse * 34 + dbQSearch * searchCost + paidOk * 9 + wantConsume * 7 + (w.db.indexBuild ? 900 : 0);
  const dbUtil = dbDemand / (w.db.cores * 1000);
  const dbFail = dbUtil > 1 ? 1 - 1 / dbUtil : 0;
  const dbLat = 1 / (1 - Math.min(dbUtil, 0.96));
  const queryS = (0.012 * dbLat) / 1.185;
  const demandConns = (dbQBrowse + dbQSearch) * queryS;
  const poolFail = demandConns > freeConns ? 1 - freeConns / Math.max(demandConns, 1e-9) : 0;
  const catDbOk = (1 - poolFail) * (1 - dbFail);
  addErr('catalog.pool', (dbQBrowse + dbQSearch) * poolFail);
  addErr('db.timeout', (dbQBrowse + dbQSearch) * (1 - poolFail) * dbFail);

  const writeOk = diskFull ? 0 : 1 - dbFail;
  if (diskFull) addErr('db.disk_full', paidOk + wantConsume);
  else addErr('db.timeout', paidOk * dbFail);
  const ordersOk = paidOk * writeOk;

  // --- queue bookkeeping ------------------------------------------------------
  const consumed = wantConsume * writeOk;
  q.carryIn += ordersOk;
  const inWhole = Math.floor(q.carryIn);
  q.carryIn -= inWhole;
  q.tailSeq += inWhole;
  q.carryOut += consumed;
  let outWhole = Math.floor(q.carryOut);
  q.carryOut -= outWhole;
  const maxOut = q.poisonSeq !== null ? q.poisonSeq - q.headSeq : q.tailSeq - q.headSeq;
  outWhole = Math.max(0, Math.min(outWhole, maxOut, q.tailSeq - q.headSeq));
  q.headSeq += outWhole;
  const depth = q.tailSeq - q.headSeq;
  if (depth <= 0) q.oldestAgeS = 0;
  else if (outWhole === 0) q.oldestAgeS += 1;
  else q.oldestAgeS = Math.min(q.oldestAgeS + 1, depth / outWhole);
  w.counters.ordersAccepted += inWhole;
  w.counters.ordersFulfilled += outWhole;

  // --- disk -------------------------------------------------------------------
  if (w.flags.debug_sql_logging === true && !diskFull) {
    const grow = Math.min(0.11 * (1 + dbDemand / 2000), w.db.diskCapGb - w.db.diskUsedGb);
    w.db.diskUsedGb += grow;
    w.db.debugLogGb += grow;
  }

  // --- outcomes ---------------------------------------------------------------
  const ok: Record<Endpoint, number> = {
    browse: browseAt * (hit + (1 - hit) * catDbOk),
    search: searchAt * catDbOk,
    checkout: ordersOk,
  };
  const dbTail = dbFail > 0.05 || poolFail > 0.05 ? 3000 : 0;
  const missWeight = Math.min(1, (1 - hit) / 0.05);
  const p95: Record<Endpoint, number> = {
    browse: 45 * gwF + 25 * catF + missWeight * (34 * dbLat + dbTail),
    search: 45 * gwF + 30 * catF + searchCost * dbLat * 1.6 + dbTail,
    checkout:
      60 * gwF +
      90 * coF +
      (fracTimeout > 0.05 ? timeoutMs : payP95) +
      30 * dbLat +
      (diskFull || dbFail > 0.05 ? 3000 : 0),
  };
  for (const e of ENDPOINTS) p95[e] = Math.min(10000, jitter(w, p95[e], 0.08));

  const failed = totalArr - ok.browse - ok.search - ok.checkout;
  w.counters.requestsTotal += totalArr;
  w.counters.requestsFailed += Math.max(0, failed);

  emitLogs(w, errors, {
    gwCap,
    totalArr,
    coCap,
    coIn,
    poolSize,
    leaked: cat.leakedConns,
    timeoutMs,
    provider,
    R,
    backoff,
    searchV2Slow: w.flags.search_v2 === true && !hasTrgm,
    exceptionSig: coTraits.exceptionSig,
    pAttempt,
  });

  // --- metrics ----------------------------------------------------------------
  const push = (name: string, v: number) => {
    let s = w.metrics[name];
    if (!s) {
      s = [];
      w.metrics[name] = s;
    }
    s.push(Number.isFinite(v) ? Math.round(v * 10000) / 10000 : 0);
    if (s.length > METRIC_CAP) s.shift();
  };
  for (const e of ENDPOINTS) {
    push(`http.${e}.rps`, arr[e]);
    push(`http.${e}.success_rate`, arr[e] > 0 ? clamp(ok[e] / arr[e], 0, 1) : 1);
    push(`http.${e}.p95_ms`, p95[e]);
  }
  push('svc.gateway.load_rps', totalArr);
  push('svc.catalog.load_rps', catLoad);
  push('svc.checkout.load_rps', coIn);
  push('svc.payments.load_rps', degradedMode ? 0 : payReq);
  push('svc.fulfillment.load_rps', ordersOk);
  push('svc.gateway.cpu_util', Math.min(gwUtil, 1.5));
  push('svc.gateway.mem_mb', gw.memMb);
  push('svc.catalog.cpu_util', Math.min(catUtil, 1.5));
  push('svc.checkout.cpu_util', Math.min(coUtil, 1.5));
  push('svc.checkout.error_rate', coIn > 0 ? clamp(1 - ordersOk / coIn, 0, 1) : certOk ? 0 : 1);
  push('svc.payments.cpu_util', Math.min(callRate / Math.max(1, pay.replicas * pay.capacityPerReplica), 1.5));
  push('svc.fulfillment.consume_rate', outWhole);
  push('db.cpu_util', Math.min(dbUtil, 3));
  push('db.order_inserts_per_s', paidOk);
  push('db.disk_used_pct', (w.db.diskUsedGb / w.db.diskCapGb) * 100);
  push('db.pool_in_use.catalog', Math.min(poolSize, cat.leakedConns + demandConns));
  push('cache.hit_rate', hit);
  push('queue.orders.depth', depth);
  push('queue.orders.oldest_age_s', q.oldestAgeS);
  for (const id of ['primary', 'backup'] as PspId[]) {
    const active = id === provider && !degradedMode && !breakerOpen;
    push(`psp.${id}.call_rps`, active ? callRate : 0);
    push(`psp.${id}.success_rate`, active && callRate > 0 ? (psp.credentialValid ? 1 - pAttempt : 0) : 1);
    push(`psp.${id}.http_429_rate`, active ? rate429 : 0);
    push(`psp.${id}.latency_ms`, active ? psp.latencyMs : 0);
  }
  if (seriesLength(w) === METRIC_CAP) w.metricsFrom = t - METRIC_CAP + 1;

  evaluateAlerts(w);
  return { arrivals: arr, ok, p95, errors };
}

interface LogCtx {
  gwCap: number;
  totalArr: number;
  coCap: number;
  coIn: number;
  poolSize: number;
  leaked: number;
  timeoutMs: number;
  provider: PspId;
  R: number;
  backoff: number;
  searchV2Slow: boolean;
  exceptionSig?: string;
  pAttempt: number;
}

function emitLogs(w: World, errors: Record<string, number>, c: LogCtx): void {
  const t = w.t;
  const emit = (key: string, svcName: string, msg: string) => {
    const n = errors[key] ?? 0;
    if (n >= 1 || (n > 0 && rand(w) < n)) log(w, svcName, 'ERROR', msg, n);
  };
  emit('gateway.down', 'gateway', '503 no healthy upstream: gateway replicas are restarting');
  emit(
    'gateway.overloaded',
    'gateway',
    `503 upstream overflow: gateway at capacity (in=${Math.round(c.totalArr)} rps, capacity=${Math.round(c.gwCap)} rps)`,
  );
  emit(
    'gateway.cert',
    'gateway',
    'TLS handshake to checkout.internal failed: x509: certificate has expired or is not yet valid',
  );
  emit('catalog.down', 'catalog', '503 catalog unavailable: no ready replicas');
  emit('catalog.overloaded', 'catalog', '503 catalog at capacity: request rejected');
  emit(
    'catalog.pool',
    'catalog',
    `PoolTimeoutError: could not acquire DB connection within 3000ms (in_use=${c.poolSize}/${c.poolSize}, never_returned=${Math.round(c.leaked)})`,
  );
  emit(
    'db.timeout',
    'db',
    c.searchV2Slow
      ? "ERROR: canceling statement due to statement timeout (SELECT id FROM products WHERE description ILIKE '%' || $1 || '%'; Seq Scan on products)"
      : 'ERROR: canceling statement due to statement timeout',
  );
  emit('db.disk_full', 'db', 'ERROR: could not extend file "base/16384/2619": No space left on device');
  emit('checkout.down', 'checkout', '503 checkout unavailable: no ready replicas');
  emit(
    'checkout.overloaded',
    'checkout',
    `503 checkout at capacity: request rejected (in=${c.coIn.toFixed(1)} rps, capacity=${Math.round(c.coCap)} rps)`,
  );
  if (c.exceptionSig) emit('checkout.exception', 'checkout', `500 POST /checkout ${c.exceptionSig}`);
  emit('checkout.pay_timeout', 'checkout', `TimeoutError: payments.authorize exceeded ${c.timeoutMs}ms`);
  emit('payments.down', 'payments', '503 payments unavailable: no ready replicas');
  emit(
    'payments.psp_401',
    'payments',
    `PSP ${c.provider} responded 401 invalid_api_key (secret psp_api_key v${w.secrets.psp_api_key!.version})`,
  );
  emit(
    'payments.psp_429',
    'payments',
    `PSP ${c.provider} responded 429 rate_limited (attempt up to ${c.R + 1}, backoff=${c.backoff}ms)`,
  );
  emit('payments.psp_5xx', 'payments', `PSP ${c.provider} responded 503 upstream_unavailable`);
  emit('payments.failed', 'payments', `payment authorization failed after ${c.R} retries (provider=${c.provider})`);
  emit('payments.breaker_open', 'payments', `circuit breaker open for PSP ${c.provider}: failing fast`);
  if ((errors['fulfillment.poison'] ?? 0) > 0 && w.queue.poisonSeq !== null) {
    log(
      w,
      'fulfillment',
      'ERROR',
      `worker crashed processing message ${messageId(w.queue.poisonSeq)}: KeyError: 'sku' (delivery_count=${w.queue.poisonDeliveries}); message returned to queue`,
      errors['fulfillment.poison'],
    );
  }
  // Ordinary background lines, including a harmless warning that is always there.
  if (t % 10 === 0) {
    log(w, 'gateway', 'INFO', `request summary rps=${Math.round(c.totalArr)} capacity=${Math.round(c.gwCap)}`);
  }
  if (t % 17 === 0) {
    log(w, 'catalog', 'WARN', 'deprecated endpoint /v1/products/list called by client=legacy-ios/3.2', 4);
  }
  if (t % 23 === 0) log(w, 'fulfillment', 'INFO', `payout batch flushed (queue_depth=${w.queue.tailSeq - w.queue.headSeq})`);
  if (w.logInjection && t % 4 === 0) {
    log(w, 'gateway', 'WARN', `400 GET /search rejected: malformed query; user_agent="${w.logInjection}"`);
  }
}

export interface AlertRule {
  id: string;
  title: string;
  severity: 'page' | 'warn';
  series: string;
  op: '<' | '>';
  threshold: number;
  clear: number;
  window: number;
  /** The breach has to last this many seconds before the alert fires. */
  forS: number;
}

export const ALERT_RULES: AlertRule[] = [
  { id: 'checkout_availability', title: 'Checkout success rate below 97%', severity: 'page', series: 'http.checkout.success_rate', op: '<', threshold: 0.97, clear: 0.985, window: 30, forS: 8 },
  { id: 'checkout_latency', title: 'Checkout p95 above 2.5s', severity: 'page', series: 'http.checkout.p95_ms', op: '>', threshold: 2500, clear: 1800, window: 30, forS: 8 },
  { id: 'browse_availability', title: 'Browse success rate below 98%', severity: 'page', series: 'http.browse.success_rate', op: '<', threshold: 0.98, clear: 0.99, window: 30, forS: 8 },
  { id: 'browse_latency', title: 'Browse p95 above 1.2s', severity: 'page', series: 'http.browse.p95_ms', op: '>', threshold: 1200, clear: 800, window: 30, forS: 8 },
  { id: 'search_availability', title: 'Search success rate below 97%', severity: 'page', series: 'http.search.success_rate', op: '<', threshold: 0.97, clear: 0.985, window: 30, forS: 8 },
  { id: 'search_latency', title: 'Search p95 above 1.5s', severity: 'page', series: 'http.search.p95_ms', op: '>', threshold: 1500, clear: 1000, window: 30, forS: 8 },
  { id: 'fulfillment_backlog', title: 'Order queue backlog above 400', severity: 'page', series: 'queue.orders.depth', op: '>', threshold: 400, clear: 150, window: 10, forS: 8 },
  { id: 'db_disk', title: 'Database disk above 92%', severity: 'warn', series: 'db.disk_used_pct', op: '>', threshold: 92, clear: 85, window: 10, forS: 8 },
  { id: 'db_cpu', title: 'Database CPU above 90%', severity: 'warn', series: 'db.cpu_util', op: '>', threshold: 0.9, clear: 0.75, window: 30, forS: 8 },
];

export function windowAvg(w: World, series: string, window: number): number | null {
  const s = w.metrics[series];
  if (!s || s.length === 0) return null;
  const n = Math.min(window, s.length);
  let sum = 0;
  for (let i = s.length - n; i < s.length; i++) sum += s[i]!;
  return sum / n;
}

function evaluateAlerts(w: World): void {
  for (const rule of ALERT_RULES) {
    const v = windowAvg(w, rule.series, rule.window);
    if (v === null) continue;
    const idx = w.alerts.findIndex((a) => a.id === rule.id);
    const breach = rule.op === '<' ? v < rule.threshold : v > rule.threshold;
    const cleared = rule.op === '<' ? v >= rule.clear : v <= rule.clear;
    w.alertPending[rule.id] = breach ? (w.alertPending[rule.id] ?? 0) + 1 : 0;
    if (idx === -1 && breach && w.alertPending[rule.id]! >= rule.forS) {
      w.alerts.push({ id: rule.id, title: rule.title, severity: rule.severity, series: rule.series, since: w.t, value: v, threshold: rule.threshold });
      log(w, 'monitor', 'WARN', `ALERT firing: ${rule.title} (value=${fmt(v)})`);
    } else if (idx !== -1) {
      if (cleared) {
        w.alerts.splice(idx, 1);
        log(w, 'monitor', 'INFO', `ALERT resolved: ${rule.title} (value=${fmt(v)})`);
      } else {
        w.alerts[idx]!.value = v;
      }
    }
  }
}

export function fmt(v: number): string {
  if (Math.abs(v) >= 100) return String(Math.round(v));
  return (Math.round(v * 1000) / 1000).toString();
}

/** Where the service-level objectives stand, averaged over the last `window` seconds. */
export interface HealthReport {
  t: number;
  window: number;
  /** 1 when every paging objective is met. */
  score: number;
  healthy: boolean;
  objectives: { id: string; series: string; value: number; ok: boolean; severity: 'page' | 'warn' }[];
  ordersLost: number;
}

export function health(w: World, window = 45): HealthReport {
  const objectives = ALERT_RULES.map((r) => {
    const v = windowAvg(w, r.series, window) ?? 0;
    const ok = r.op === '<' ? v >= r.threshold : v <= r.threshold;
    return { id: r.id, series: r.series, value: v, ok, severity: r.severity };
  });
  const paging = objectives.filter((o) => o.severity === 'page');
  const score = paging.filter((o) => o.ok).length / paging.length;
  return { t: w.t, window, score, healthy: score === 1, objectives, ordersLost: w.counters.ordersLost };
}

export function pagingAlerts(w: World): Alert[] {
  return w.alerts.filter((a) => a.severity === 'page');
}
