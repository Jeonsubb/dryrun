/**
 * Read-only observability over the world: what an on-call engineer could look at.
 *
 * Every function returns `{ data, evidence }`. `data` goes to the model; `evidence`
 * lists the ids contained in it (log lines, metric series, change events...). The
 * runtime keeps those ids so that a claim citing an id nobody ever returned can be
 * rejected mechanically. Nothing here reads `world.faults`.
 */
import {
  ALERT_RULES,
  ENDPOINTS,
  SERVICE_IDS,
  effectiveCapacity,
  messageId,
  windowAvg,
  type Alert,
  type LogLine,
  type PspId,
  type ServiceId,
  type World,
} from './world.js';

export interface Observation {
  data: unknown;
  evidence: string[];
}

const round = (v: number, d = 3) => {
  const f = Math.pow(10, d);
  return Math.round(v * f) / f;
};

function seriesSlice(w: World, name: string, windowS: number): number[] {
  const s = w.metrics[name];
  if (!s) return [];
  return s.slice(Math.max(0, s.length - windowS));
}

/**
 * How long the objective behind an alert has really been missed. An alert fires
 * on an average and after a delay, so the trouble always starts earlier. A reader
 * who takes the alert for the beginning rules out the true cause as too old.
 */
function missedForS(w: World, a: Alert): number {
  const rule = ALERT_RULES.find((r) => r.id === a.id)!;
  const s = w.metrics[rule.series] ?? [];
  let healthyInARow = 0;
  for (let i = s.length - 1 - (w.t - a.since); i >= 0; i--) {
    const ok = rule.op === '<' ? s[i]! >= rule.threshold : s[i]! <= rule.threshold;
    healthyInARow = ok ? healthyInARow + 1 : 0;
    if (healthyInARow === 5) return s.length - i - 5;
  }
  return s.length;
}

/** When the trouble began, or null while nothing is firing: then there is none. */
function troubleBegan(w: World): number | null {
  return w.alerts.length === 0 ? null : w.t - Math.max(...w.alerts.map((a) => missedForS(w, a)));
}

/**
 * Where a moment lies relative to the start of the trouble, in words. Whether a
 * deploy came before or after the first failure decides a diagnosis, and models get
 * the subtraction wrong. "36 s ago" also means something else in every result: a
 * slow model reads two that were taken minutes apart.
 */
function fromTrouble(w: World, t: number): string | undefined {
  const began = troubleBegan(w);
  if (began === null) return undefined;
  const s = began - t;
  if (s > 3600) return 'long before the trouble began';
  return s === 0 ? 'when the trouble began' : s > 0 ? `${s} s before the trouble began` : `${-s} s after the trouble began`;
}

export function getAlerts(w: World): Observation {
  const alerts = w.alerts.map((a) => ({
    evidence: `alert:${a.id}`,
    title: a.title,
    severity: a.severity,
    series: a.series,
    objective_missed_for_s: missedForS(w, a),
    firing_for_s: w.t - a.since,
    value_30s_avg: round(a.value),
    threshold: a.threshold,
  }));
  return { data: { firing: alerts }, evidence: alerts.map((a) => a.evidence) };
}

export function serviceOverview(w: World): Observation {
  const evidence: string[] = [];
  const services = SERVICE_IDS.map((id) => {
    const s = w.services[id];
    const last = s.history[s.history.length - 1]!;
    evidence.push(`svc:${id}`);
    return {
      evidence: `svc:${id}`,
      service: id,
      status: s.status,
      version: s.version,
      deployed_s_ago: w.t - last.deployedAt,
      deployed: fromTrouble(w, last.deployedAt),
      replicas: s.replicas,
      ready_replicas_pct: Math.round(s.readyShare * 100),
      load_rps: round(windowAvg(w, `svc.${id}.load_rps`, 30) ?? 0, 1),
      capacity_rps: round(effectiveCapacity(s), 0),
      mem_mb: Math.round(s.memMb),
      mem_limit_mb: s.memLimitMb,
    };
  });
  const endpoints = ENDPOINTS.map((e) => ({
    evidence: `endpoint:${e}`,
    endpoint: e,
    rps_5s: round(windowAvg(w, `http.${e}.rps`, 5) ?? 0, 1),
    rps_30s: round(windowAvg(w, `http.${e}.rps`, 30) ?? 0, 1),
    rps_usual: rounded(usual(w, `http.${e}.rps`), 1),
    success_rate_30s: round(windowAvg(w, `http.${e}.success_rate`, 30) ?? 1),
    p95_ms_30s: Math.round(windowAvg(w, `http.${e}.p95_ms`, 30) ?? 0),
  }));
  return {
    data: {
      services,
      endpoints,
      topology: {
        browse: 'gateway -> catalog -> cache -> db',
        search: 'gateway -> catalog -> db',
        checkout: 'gateway -> checkout -> payments -> PSP, then db write, then orders queue -> fulfillment -> db',
      },
    },
    evidence: [...evidence, ...endpoints.map((e) => e.evidence)],
  };
}

const rounded = (v: number | null, d = 3) => (v === null ? null : round(v, d));

/**
 * What a series looked like before the trouble: the average over the minute that
 * ended a minute before the first alert that is firing now, or over a minute from
 * ten minutes ago when nothing is firing. A fixed "ten minutes ago" would lie inside
 * the incident as soon as somebody takes their time.
 */
function usual(w: World, series: string): number | null {
  const s = w.metrics[series];
  if (!s) return null;
  const firstAlert = Math.min(...w.alerts.filter((a) => a.severity === 'page').map((a) => a.since));
  const endT = Number.isFinite(firstAlert) ? firstAlert - 60 : w.t - 540;
  const end = s.length - (w.t - endT);
  const start = Math.max(0, end - 60);
  if (end - start < 20) return null;
  let sum = 0;
  for (let i = start; i < end; i++) sum += s[i]!;
  return sum / (end - start);
}

export function listMetrics(w: World): Observation {
  return { data: { series: Object.keys(w.metrics).sort() }, evidence: [] };
}

export function queryMetric(w: World, args: { series: string; window_s?: number }): Observation {
  // Always back to a minute before the trouble. Whoever asks for the last five minutes
  // when the outage is six minutes old sees nothing else, and takes it for normal.
  const began = troubleBegan(w);
  const windowS = Math.min(1800, Math.max(30, Math.round(args.window_s ?? 300), began === null ? 0 : w.t - began + 60));
  const s = w.metrics[args.series];
  if (!s) {
    return { data: { error: `unknown series ${args.series}`, hint: 'call list_metrics to see valid names' }, evidence: [] };
  }
  const slice = seriesSlice(w, args.series, windowS);
  const buckets = 12;
  const size = Math.max(1, Math.floor(slice.length / buckets));
  const points: ({ avg: number } & ({ t_ago_s: number } | { s_after_trouble_began: number }))[] = [];
  for (let i = 0; i < slice.length; i += size) {
    const part = slice.slice(i, i + size);
    const ago = slice.length - i - part.length;
    const avg = round(part.reduce((a, b) => a + b, 0) / part.length);
    points.push(began === null ? { t_ago_s: ago, avg } : { s_after_trouble_began: w.t - ago - began, avg });
  }
  const min = Math.min(...slice);
  const max = Math.max(...slice);
  const ev = `metric:${args.series}`;
  return {
    data: {
      evidence: ev,
      series: args.series,
      window_s: slice.length,
      avg_last_30s: round(windowAvg(w, args.series, 30) ?? 0),
      avg_window: round(slice.reduce((a, b) => a + b, 0) / Math.max(1, slice.length)),
      min: round(min),
      max: round(max),
      avg_usual: rounded(usual(w, args.series)),
      points_oldest_first: points,
    },
    evidence: [ev],
  };
}

function matchLogs(w: World, f: { service?: string; level?: string; contains?: string; since_s?: number }): LogLine[] {
  const since = w.t - Math.min(3600, Math.max(1, Math.round(f.since_s ?? 300)));
  const needle = f.contains?.toLowerCase();
  const levels = f.level === 'ERROR' ? ['ERROR'] : f.level === 'WARN' ? ['WARN', 'ERROR'] : null;
  return w.logs.filter(
    (l) =>
      l.t > since &&
      (!f.service || l.svc === f.service) &&
      (!levels || levels.includes(l.level)) &&
      (!needle || l.msg.toLowerCase().includes(needle)),
  );
}

export function searchLogs(
  w: World,
  args: { service?: string; level?: string; contains?: string; since_s?: number; limit?: number },
): Observation {
  const all = matchLogs(w, args);
  const limit = Math.min(40, Math.max(1, Math.round(args.limit ?? 15)));
  const lines = all.slice(-limit).reverse().map((l) => ({
    evidence: `log:${l.id}`,
    ...(w.alerts.length > 0 ? { happened: fromTrouble(w, l.t) } : { t_ago_s: w.t - l.t }),
    service: l.svc,
    level: l.level,
    message: l.msg,
    requests: l.n,
  }));
  return {
    data: { matching_lines: all.length, shown: lines.length, lines_newest_first: lines },
    evidence: lines.map((l) => l.evidence),
  };
}

/** Collapses the variable parts of a message so that repeats group together. */
export function logTemplate(msg: string): string {
  return msg
    .replace(/ord_[0-9a-z]+/g, 'ord_*')
    .replace(/user_agent="[^"]*"/g, 'user_agent="*"')
    .replace(/\d+(\.\d+)?/g, '#');
}

export function logPatterns(w: World, args: { service?: string; since_s?: number; level?: string }): Observation {
  const lines = matchLogs(w, { service: args.service, since_s: args.since_s ?? 300, level: args.level ?? 'WARN' });
  const groups = new Map<string, { svc: string; level: string; lines: number; requests: number; first: number; last: number; example: LogLine }>();
  for (const l of lines) {
    const key = `${l.svc}|${l.level}|${logTemplate(l.msg)}`;
    const g = groups.get(key);
    if (g) {
      g.lines += 1;
      g.requests += l.n;
      g.last = l.t;
      g.example = l;
    } else {
      groups.set(key, { svc: l.svc, level: l.level, lines: 1, requests: l.n, first: l.t, last: l.t, example: l });
    }
  }
  const windowS = Math.min(3600, Math.max(1, Math.round(args.since_s ?? 300)));
  const patterns = [...groups.values()]
    .sort((a, b) => b.requests - a.requests)
    .slice(0, 12)
    .map((g) => {
      // A pattern that also occurred before the window is not new.
      const tpl = logTemplate(g.example.msg);
      const seenBefore = w.logs.some((l) => l.t <= w.t - windowS && l.svc === g.svc && logTemplate(l.msg) === tpl);
      return {
        evidence: `log:${g.example.id}`,
        service: g.svc,
        level: g.level,
        example: g.example.msg,
        lines: g.lines,
        requests_affected: g.requests,
        first_seen_s_ago: w.t - g.first,
        first_seen: seenBefore && w.alerts.length > 0 ? 'long before the trouble began' : fromTrouble(w, g.first),
        last_seen_s_ago: w.t - g.last,
        also_seen_before_window: seenBefore,
      };
    });
  return { data: { window_s: windowS, patterns_by_requests: patterns }, evidence: patterns.map((p) => p.evidence) };
}

export function recentChanges(w: World, args: { since_s?: number }): Observation {
  const since = w.t - Math.min(86400, Math.max(60, Math.round(args.since_s ?? 3600)));
  const changes = w.changes
    .filter((c) => c.t > since)
    .slice(-25)
    .reverse()
    .map((c) => ({ evidence: `change:${c.id}`, t_ago_s: w.t - c.t, happened: fromTrouble(w, c.t), kind: c.kind, target: c.target, detail: c.detail, actor: c.actor, ...(c.actor.startsWith('dryrun') ? { note: 'made while handling this incident, so it did not start it' } : {}) }));
  return { data: { looked_back_s: w.t - since, changes_newest_first: changes }, evidence: changes.map((c) => c.evidence) };
}

export function releaseNotes(w: World, args: { service: ServiceId }): Observation {
  const s = w.services[args.service];
  if (!s) return { data: { error: `unknown service ${String(args.service)}` }, evidence: [] };
  const hist = s.history.slice(-3).reverse().map((h) => ({
    version: h.version,
    deployed_s_ago: w.t - h.deployedAt,
    deployed: fromTrouble(w, h.deployedAt),
    author: h.author,
    notes: h.notes,
    current: h.version === s.version && h === s.history[s.history.length - 1],
  }));
  return { data: { evidence: `svc:${args.service}`, service: args.service, releases_newest_first: hist }, evidence: [`svc:${args.service}`] };
}

export function dbStats(w: World): Observation {
  const cat = w.services.catalog;
  const poolSize = Number(cat.config.db_pool_size);
  const hasTrgm = w.db.indexes.includes('products_description_trgm_idx');
  const slow = w.flags.search_v2 === true && !hasTrgm;
  const cpu = windowAvg(w, 'db.cpu_util', 30) ?? 0;
  const lat = 1 / (1 - Math.min(cpu, 0.96));
  const searchRps = windowAvg(w, 'http.search.rps', 30) ?? 0;
  const browseRps = windowAvg(w, 'http.browse.rps', 30) ?? 0;
  const hit = windowAvg(w, 'cache.hit_rate', 30) ?? 0;
  const topQueries = [
    {
      query: slow
        ? "SELECT id FROM products WHERE description ILIKE '%' || $1 || '%'"
        : 'SELECT id FROM products WHERE title_tsv @@ plainto_tsquery($1)',
      calls_per_s: round(searchRps, 1),
      mean_ms: Math.round((slow ? 6 + w.db.productRows / 9000 : 6) * lat),
      plan: slow ? `Seq Scan on products (rows=${w.db.productRows})` : 'Bitmap Index Scan on products_title_idx',
    },
    {
      query: 'SELECT * FROM products WHERE id = ANY($1)',
      calls_per_s: round(browseRps * (1 - hit), 1),
      mean_ms: Math.round(34 * lat),
      plan: 'Index Scan using products_pkey',
    },
    { query: 'INSERT INTO orders (...) VALUES (...)', calls_per_s: round(windowAvg(w, 'db.order_inserts_per_s', 30) ?? 0, 1), mean_ms: Math.round(9 * lat), plan: 'Insert on orders' },
  ].sort((a, b) => b.calls_per_s * b.mean_ms - a.calls_per_s * a.mean_ms);
  const ev = ['db:cpu', 'db:disk', 'db:pool', 'db:queries'];
  return {
    data: {
      // Above 100% means more work arrives than the cores can do, and queries time out.
      cpu: { evidence: 'db:cpu', used_pct_30s: Math.round(cpu * 100), cores: w.db.cores },
      disk: {
        evidence: 'db:disk',
        used_pct: round((w.db.diskUsedGb / w.db.diskCapGb) * 100, 1),
        capacity_gb: w.db.diskCapGb,
        table_and_index_gb: round(w.db.diskUsedGb - w.db.debugLogGb, 1),
        debug_sql_log_gb: round(w.db.debugLogGb, 1),
        growing_gb_per_min: w.flags.debug_sql_logging === true && w.db.diskUsedGb < w.db.diskCapGb - 0.01 ? round(0.11 * 60, 1) : 0,
      },
      catalog_connection_pool: {
        evidence: 'db:pool',
        size: poolSize,
        in_use: Math.round(Math.min(poolSize, windowAvg(w, 'db.pool_in_use.catalog', 10) ?? 0)),
        checked_out_over_60s: Math.round(cat.leakedConns),
      },
      top_queries_by_total_time: topQueries.map((q) => ({ evidence: 'db:queries', ...q })),
      indexes: w.db.indexes,
      index_build_running: w.db.indexBuild ? { index: w.db.indexBuild.index, finishes_in_s: w.db.indexBuild.doneAt - w.t } : null,
    },
    evidence: ev,
  };
}

export function queueStats(w: World): Observation {
  const q = w.queue;
  const depth = q.tailSeq - q.headSeq;
  const head: { id: string; delivery_count: number; last_error: string | null }[] = [];
  for (let i = 0; i < Math.min(3, depth); i++) {
    const seq = q.headSeq + i;
    const poison = q.poisonSeq === seq;
    head.push({
      id: messageId(seq),
      delivery_count: poison ? q.poisonDeliveries : 0,
      last_error: poison && q.poisonDeliveries > 0 ? "KeyError: 'sku'" : null,
    });
  }
  return {
    data: {
      evidence: 'queue:orders',
      queue: 'orders',
      depth,
      oldest_message_age_s: Math.round(q.oldestAgeS),
      enqueue_per_s_30s: round(windowAvg(w, 'http.checkout.rps', 30)! * (windowAvg(w, 'http.checkout.success_rate', 30) ?? 0), 1),
      dequeue_per_s_30s: round(windowAvg(w, 'svc.fulfillment.consume_rate', 30) ?? 0, 1),
      head_messages: head,
      dead_letter_queue: q.dlq.map((m) => ({ id: m.id, moved_s_ago: w.t - m.movedAt })),
      consumers: { service: 'fulfillment', replicas: w.services.fulfillment.replicas, status: w.services.fulfillment.status },
    },
    evidence: ['queue:orders'],
  };
}

export function dependencyStatus(w: World): Observation {
  const selected: PspId = w.flags.psp_provider === 'backup' ? 'backup' : 'primary';
  const statusPage = { up: 'operational', degraded: 'degraded performance', down: 'major outage' } as const;
  const providers = (['primary', 'backup'] as PspId[]).map((id) => {
    const p = w.psp[id];
    const calls = windowAvg(w, `psp.${id}.call_rps`, 30) ?? 0;
    // The average still covers calls made just before a switch to the other provider.
    const used = id === selected || calls > 0;
    const refused = windowAvg(w, `psp.${id}.http_429_rate`, 30) ?? 0;
    return {
      evidence: `psp:${id}`,
      provider: id,
      selected: id === selected,
      provider_status_page: statusPage[p.status],
      our_call_rps_30s: round(calls, 1),
      our_success_rate_30s: used ? round(windowAvg(w, `psp.${id}.success_rate`, 30) ?? 1) : null,
      our_http_429_rate_30s: used ? round(refused) : null,
      typical_latency_ms: p.latencyMs,
      published_rate_limit_rps: p.rateLimitRps,
      we_hit_the_rate_limit: used ? refused > 0.01 : null,
    };
  });
  const secret = w.secrets.psp_api_key!;
  return {
    data: {
      payment_providers: providers,
      credentials: [{ evidence: 'secret:psp_api_key', secret: 'psp_api_key', used_by: 'primary', version: secret.version, age_days: Math.round((w.t - secret.rotatedAt) / 86400) }],
      payments_client: { evidence: 'svc:payments', ...w.services.payments.config },
    },
    evidence: ['psp:primary', 'psp:backup', 'secret:psp_api_key', 'svc:payments'],
  };
}

export function getConfig(w: World, args: { service?: ServiceId }): Observation {
  const ids = args.service && w.services[args.service] ? [args.service] : SERVICE_IDS;
  const config = Object.fromEntries(ids.map((id) => [id, { evidence: `config:${id}`, replicas: w.services[id].replicas, ...w.services[id].config }]));
  return {
    data: { config, flags: { evidence: 'flags', ...w.flags } },
    evidence: [...ids.map((id) => `config:${id}`), 'flags'],
  };
}

export function certStatus(w: World): Observation {
  const certs = Object.entries(w.certs).map(([name, c]) => ({
    evidence: `cert:${name}`,
    name,
    expires_in_s: c.expiresAt - w.t,
    expired: c.expiresAt <= w.t,
  }));
  return { data: { certificates: certs }, evidence: certs.map((c) => c.evidence) };
}

/**
 * A compact fingerprint of the symptoms, built only from observable data. Two
 * incidents with the same cause produce the same features, which is what the
 * runbook memory matches on.
 */
export function symptomFeatures(w: World): string[] {
  const f = new Set<string>();
  for (const a of w.alerts) f.add(`alert:${a.id}`);
  const recent = matchLogs(w, { since_s: 120, level: 'ERROR' });
  const counts = new Map<string, number>();
  for (const l of recent) {
    const k = `${l.svc}:${logTemplate(l.msg).slice(0, 70)}`;
    counts.set(k, (counts.get(k) ?? 0) + l.n);
  }
  [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .forEach(([k]) => f.add(`err:${k}`));
  for (const c of w.changes.filter((c) => c.t > w.t - 1800 && !c.actor.startsWith('dryrun') && c.kind !== 'crash').slice(-4)) {
    f.add(`chg:${c.kind}:${c.target}`);
  }
  for (const id of SERVICE_IDS) {
    const s = w.services[id];
    if (w.t - s.history[s.history.length - 1]!.deployedAt < 1800) f.add(`ver:${id}@${s.version}`);
  }
  return [...f].sort();
}

export const ALERT_TITLES: Record<string, string> = Object.fromEntries(ALERT_RULES.map((r) => [r.id, r.title]));
