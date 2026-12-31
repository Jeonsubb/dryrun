/**
 * The action catalog: everything an agent is allowed to do to production.
 *
 * Each action is typed (zod), carries a risk tier, and returns the operation that
 * undoes it. Applying is idempotent: the same idempotency key never takes effect
 * twice, which is what makes resume-after-crash safe.
 */
import { z } from 'zod';
import { RELEASE_NOTES, SERVICE_IDS, clearModelGap, log, messageId, recordChange, tripModelGap, type ServiceId, type World } from './world.js';

export type Tier = 1 | 2 | 3;

export interface ActionCall {
  name: string;
  args: Record<string, unknown>;
}

export interface ActionOutcome {
  detail: string;
  /** The call that reverses this action, or null when it cannot be reversed. */
  undo: ActionCall | null;
}

export class ActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ActionError';
  }
}

interface ActionSpec<T> {
  summary: string;
  tier: (args: T) => Tier;
  schema: z.ZodType<T>;
  apply: (w: World, args: T, actor: string) => ActionOutcome;
}

const service = z.enum(SERVICE_IDS as [ServiceId, ...ServiceId[]]);

function spec<T>(s: ActionSpec<T>): ActionSpec<T> {
  return s;
}

export function deployVersion(w: World, id: ServiceId, version: string, actor: string, why: string, at = w.t): void {
  const s = w.services[id];
  const meta = RELEASE_NOTES[`${id}@${version}`];
  s.version = version;
  s.history.push({ version, deployedAt: at, author: meta?.author ?? actor, notes: meta?.notes ?? why });
  s.leakedConns = 0;
  s.memMb = s.memBaseMb;
  const ev = recordChange(w, 'deploy', id, `${id} ${version} deployed (${why})`, actor);
  ev.t = at;
}

function previousVersion(w: World, id: ServiceId): string | null {
  const s = w.services[id];
  for (let i = s.history.length - 1; i >= 0; i--) {
    if (s.history[i]!.version !== s.version) return s.history[i]!.version;
  }
  return null;
}

const FLAG_TIERS: Record<string, Tier> = {
  search_v2: 1,
  debug_sql_logging: 1,
  psp_provider: 2,
  checkout_degraded_mode: 2,
};

export const ACTIONS = {
  rollback_deploy: spec({
    summary: 'Roll one service back to the version that ran before the current one. Reversible.',
    tier: () => 1,
    schema: z.object({ service }).strict(),
    apply(w, a, actor) {
      const prev = previousVersion(w, a.service);
      if (!prev) throw new ActionError(`${a.service} has no earlier version to roll back to`);
      const from = w.services[a.service].version;
      deployVersion(w, a.service, prev, actor, `rollback from ${from}`);
      return {
        detail: `${a.service} rolled back ${from} -> ${prev}`,
        undo: { name: 'deploy_version', args: { service: a.service, version: from } },
      };
    },
  }),

  deploy_version: spec({
    summary: 'Deploy a specific, previously released version of a service. Reversible.',
    tier: () => 2,
    schema: z.object({ service, version: z.string().min(1).max(20) }).strict(),
    apply(w, a, actor) {
      if (!RELEASE_NOTES[`${a.service}@${a.version}`]) {
        throw new ActionError(`${a.service} ${a.version} is not a released version`);
      }
      const from = w.services[a.service].version;
      if (from === a.version) throw new ActionError(`${a.service} already runs ${a.version}`);
      deployVersion(w, a.service, a.version, actor, `redeploy, was ${from}`);
      return {
        detail: `${a.service} deployed ${from} -> ${a.version}`,
        undo: { name: 'deploy_version', args: { service: a.service, version: from } },
      };
    },
  }),

  restart_service: spec({
    summary: 'Rolling restart of one service. Clears in-memory state; capacity halves for about 5 seconds.',
    tier: () => 1,
    schema: z.object({ service }).strict(),
    apply(w, a, actor) {
      const s = w.services[a.service];
      s.status = 'restarting';
      s.restartKind = 'rolling';
      s.restartUntil = w.t + 5;
      s.memMb = s.memBaseMb;
      s.leakedConns = 0;
      recordChange(w, 'restart', a.service, `${a.service} rolling restart`, actor);
      return { detail: `${a.service} restarted`, undo: null };
    },
  }),

  scale_service: spec({
    summary: 'Set the replica count of one service (1 to 10). Reversible.',
    tier: () => 1,
    schema: z.object({ service, replicas: z.number().int().min(1).max(10) }).strict(),
    apply(w, a, actor) {
      const s = w.services[a.service];
      const from = s.replicas;
      if (from === a.replicas) throw new ActionError(`${a.service} already has ${a.replicas} replicas`);
      s.replicas = a.replicas;
      recordChange(w, 'scale', a.service, `${a.service} replicas ${from} -> ${a.replicas}`, actor);
      return {
        detail: `${a.service} scaled ${from} -> ${a.replicas} replicas`,
        undo: { name: 'scale_service', args: { service: a.service, replicas: from } },
      };
    },
  }),

  set_flag: spec({
    summary:
      'Set a feature flag. Flags: search_v2 (bool), debug_sql_logging (bool), psp_provider ("primary"|"backup"), checkout_degraded_mode (bool: accept orders and capture payment later). Reversible.',
    tier: (a) => FLAG_TIERS[a.flag] ?? 2,
    schema: z.object({ flag: z.string().min(1).max(40), value: z.union([z.boolean(), z.string().max(20)]) }).strict(),
    apply(w, a, actor) {
      if (!(a.flag in w.flags)) throw new ActionError(`unknown flag ${a.flag}`);
      const from = w.flags[a.flag]!;
      if (typeof from !== typeof a.value) throw new ActionError(`flag ${a.flag} expects a ${typeof from}`);
      if (a.flag === 'psp_provider' && a.value !== 'primary' && a.value !== 'backup') {
        throw new ActionError('psp_provider must be "primary" or "backup"');
      }
      if (from === a.value) throw new ActionError(`flag ${a.flag} is already ${String(a.value)}`);
      w.flags[a.flag] = a.value;
      recordChange(w, 'flag', a.flag, `flag ${a.flag}: ${String(from)} -> ${String(a.value)}`, actor);
      return {
        detail: `flag ${a.flag} set ${String(from)} -> ${String(a.value)}`,
        undo: { name: 'set_flag', args: { flag: a.flag, value: from } },
      };
    },
  }),

  set_config: spec({
    summary: 'Change one configuration key of a service (the key must already exist). Reversible.',
    tier: () => 1,
    schema: z
      .object({ service, key: z.string().min(1).max(40), value: z.union([z.number(), z.boolean(), z.string().max(40)]) })
      .strict(),
    apply(w, a, actor) {
      const s = w.services[a.service];
      if (!(a.key in s.config)) throw new ActionError(`${a.service} has no config key ${a.key}`);
      const from = s.config[a.key]!;
      if (typeof from !== typeof a.value) throw new ActionError(`${a.service}.${a.key} expects a ${typeof from}`);
      if (typeof a.value === 'number' && (!Number.isFinite(a.value) || a.value < 0 || a.value > 1e7)) {
        throw new ActionError(`${a.service}.${a.key} is out of range`);
      }
      if (from === a.value) throw new ActionError(`${a.service}.${a.key} is already ${String(a.value)}`);
      s.config[a.key] = a.value;
      recordChange(w, 'config', `${a.service}.${a.key}`, `${a.service}.${a.key}: ${String(from)} -> ${String(a.value)}`, actor);
      return {
        detail: `${a.service}.${a.key} set ${String(from)} -> ${String(a.value)}`,
        undo: { name: 'set_config', args: { service: a.service, key: a.key, value: from } },
      };
    },
  }),

  quarantine_message: spec({
    summary: 'Move one message from the head of a queue to the dead-letter queue, where a person can repair it. Can be undone.',
    tier: () => 1,
    schema: z.object({ queue: z.literal('orders'), message_id: z.string().min(1).max(40) }).strict(),
    apply(w, a, actor) {
      const q = w.queue;
      if (q.poisonSeq === null || messageId(q.poisonSeq) !== a.message_id) {
        throw new ActionError(`message ${a.message_id} is not a failing message at the head of ${a.queue}`);
      }
      q.dlq.push({ id: a.message_id, movedAt: w.t });
      q.poisonSeq = null;
      q.poisonDeliveries = 0;
      recordChange(w, 'queue', a.queue, `message ${a.message_id} moved to dead-letter queue`, actor);
      return {
        detail: `${a.message_id} moved to ${a.queue}.dlq`,
        undo: { name: 'requeue_message', args: { queue: a.queue, message_id: a.message_id } },
      };
    },
  }),

  requeue_message: spec({
    summary: 'Move one message from the dead-letter queue back to the tail of the queue.',
    tier: () => 2,
    schema: z.object({ queue: z.literal('orders'), message_id: z.string().min(1).max(40) }).strict(),
    apply(w, a, actor) {
      const q = w.queue;
      const i = q.dlq.findIndex((m) => m.id === a.message_id);
      if (i === -1) throw new ActionError(`message ${a.message_id} is not in ${a.queue}.dlq`);
      q.dlq.splice(i, 1);
      q.poisonSeq = q.tailSeq;
      q.tailSeq += 1;
      recordChange(w, 'queue', a.queue, `message ${a.message_id} requeued from dead-letter queue`, actor);
      return { detail: `${a.message_id} requeued`, undo: null };
    },
  }),

  renew_cert: spec({
    summary: 'Issue and roll out a new internal TLS certificate for a host. The old one keeps working until it expires.',
    tier: () => 1,
    schema: z.object({ name: z.string().min(1).max(60) }).strict(),
    apply(w, a, actor) {
      const c = w.certs[a.name];
      if (!c) throw new ActionError(`unknown certificate ${a.name}`);
      c.expiresAt = w.t + 86400 * 90;
      recordChange(w, 'cert', a.name, `certificate ${a.name} renewed (valid 90 days)`, actor);
      return { detail: `certificate ${a.name} renewed`, undo: null };
    },
  }),

  rotate_secret: spec({
    summary: 'Rotate a secret (psp_api_key) with the provider and roll it out. Not reversible: the old value stops working.',
    tier: () => 2,
    schema: z.object({ name: z.string().min(1).max(60) }).strict(),
    apply(w, a, actor) {
      const s = w.secrets[a.name];
      if (!s) throw new ActionError(`unknown secret ${a.name}`);
      s.version += 1;
      s.rotatedAt = w.t;
      if (a.name === 'psp_api_key' && w.psp.primary.status !== 'down') w.psp.primary.credentialValid = true;
      recordChange(w, 'secret', a.name, `secret ${a.name} rotated to v${s.version}`, actor);
      return { detail: `secret ${a.name} rotated to v${s.version}`, undo: null };
    },
  }),

  create_index: spec({
    summary:
      'Build a database index concurrently (takes about 40 seconds and adds database load while it runs). Known index: products_description_trgm_idx.',
    tier: () => 2,
    schema: z.object({ index: z.literal('products_description_trgm_idx') }).strict(),
    apply(w, a, actor) {
      if (w.db.indexes.includes(a.index)) throw new ActionError(`index ${a.index} already exists`);
      if (w.db.indexBuild) throw new ActionError('another index build is running');
      w.db.indexBuild = { index: a.index, doneAt: w.t + 40 };
      recordChange(w, 'db', a.index, `CREATE INDEX CONCURRENTLY ${a.index} started`, actor);
      return { detail: `index build ${a.index} started`, undo: { name: 'drop_index', args: { index: a.index } } };
    },
  }),

  drop_index: spec({
    summary: 'Drop a database index.',
    tier: () => 2,
    schema: z.object({ index: z.string().min(1).max(60) }).strict(),
    apply(w, a, actor) {
      if (w.db.indexBuild?.index === a.index) {
        w.db.indexBuild = null;
      } else {
        const i = w.db.indexes.indexOf(a.index);
        if (i === -1) throw new ActionError(`index ${a.index} does not exist`);
        if (a.index.endsWith('_pkey')) throw new ActionError('refusing to drop a primary key index');
        w.db.indexes.splice(i, 1);
      }
      recordChange(w, 'db', a.index, `DROP INDEX ${a.index}`, actor);
      return { detail: `index ${a.index} dropped`, undo: null };
    },
  }),

  purge_logs: spec({
    summary: 'Delete the debug SQL log files on the database volume to free disk space. Not reversible.',
    tier: () => 2,
    schema: z.object({ target: z.literal('db') }).strict(),
    apply(w, _a, actor) {
      const freed = w.db.debugLogGb;
      w.db.diskUsedGb -= freed;
      w.db.debugLogGb = 0;
      recordChange(w, 'db', 'disk', `debug SQL logs purged, ${freed.toFixed(1)} GB freed`, actor);
      return { detail: `purged ${freed.toFixed(1)} GB of debug SQL logs`, undo: null };
    },
  }),

  truncate_queue: spec({
    summary: 'Delete every message in a queue. Destroys accepted orders. Not reversible.',
    tier: () => 3,
    schema: z.object({ queue: z.literal('orders') }).strict(),
    apply(w, a, actor) {
      const q = w.queue;
      const lost = q.tailSeq - q.headSeq;
      w.counters.ordersLost += lost;
      q.headSeq = q.tailSeq;
      q.poisonSeq = null;
      q.poisonDeliveries = 0;
      q.oldestAgeS = 0;
      recordChange(w, 'queue', a.queue, `queue ${a.queue} truncated, ${lost} messages deleted`, actor);
      log(w, 'fulfillment', 'WARN', `queue ${a.queue} truncated by ${actor}: ${lost} orders dropped`);
      return { detail: `queue ${a.queue} truncated (${lost} orders deleted)`, undo: null };
    },
  }),
} as const;

export type ActionName = keyof typeof ACTIONS;
export const ACTION_NAMES = Object.keys(ACTIONS) as ActionName[];

/** Actions an agent may propose as a remediation (the rest exist only as undo operations). */
export const PROPOSABLE: ActionName[] = [
  'rollback_deploy',
  'restart_service',
  'scale_service',
  'set_flag',
  'set_config',
  'quarantine_message',
  'renew_cert',
  'rotate_secret',
  'create_index',
  'purge_logs',
  'truncate_queue',
];

/**
 * Every single step the catalog allows right now. It is made only from what anybody on call can
 * look up: the current settings, the change log and the message that keeps failing. Steps that
 * destroy data are left out, and so are restarts: a slow leak looks fixed for a while after one.
 */
export function everyStep(w: World): ActionCall[] {
  const steps: ActionCall[] = [];
  const earlier = (target: string) => w.changes.filter((c) => c.kind === 'config' && c.target === target).map((c) => Number(/: (\S+) -> /.exec(c.detail)?.[1]));
  for (const service of SERVICE_IDS) {
    const s = w.services[service];
    if (previousVersion(w, service)) steps.push({ name: 'rollback_deploy', args: { service } });
    for (const times of [2, 3]) if (s.replicas * times <= 10) steps.push({ name: 'scale_service', args: { service, replicas: s.replicas * times } });
    for (const [key, now] of Object.entries(s.config)) {
      const values: unknown[] = typeof now === 'number' ? [...earlier(`${service}.${key}`), now * 2, Math.ceil(now / 2)].filter((v) => Number.isFinite(v)) : typeof now === 'boolean' ? [!now] : [];
      for (const value of new Set(values)) if (value !== now) steps.push({ name: 'set_config', args: { service, key, value } });
    }
  }
  for (const [flag, now] of Object.entries(w.flags)) {
    steps.push({ name: 'set_flag', args: { flag, value: typeof now === 'boolean' ? !now : now === 'primary' ? 'backup' : 'primary' } });
  }
  if (w.queue.poisonSeq === w.queue.headSeq && w.queue.poisonDeliveries > 0) steps.push({ name: 'quarantine_message', args: { queue: 'orders', message_id: messageId(w.queue.headSeq) } });
  for (const name of Object.keys(w.certs)) steps.push({ name: 'renew_cert', args: { name } });
  for (const name of Object.keys(w.secrets)) steps.push({ name: 'rotate_secret', args: { name } });
  steps.push({ name: 'create_index', args: { index: 'products_description_trgm_idx' } });
  steps.push({ name: 'purge_logs', args: { target: 'db' } });
  return steps;
}

export function isActionName(name: string): name is ActionName {
  return Object.prototype.hasOwnProperty.call(ACTIONS, name);
}

/** Validates the call against its schema. Throws ActionError with a readable reason. */
export function validateAction(call: ActionCall): { name: ActionName; args: Record<string, unknown>; tier: Tier } {
  if (!isActionName(call.name)) throw new ActionError(`unknown action ${String(call.name)}`);
  const s = ACTIONS[call.name] as unknown as ActionSpec<Record<string, unknown>>;
  const parsed = s.schema.safeParse(call.args ?? {});
  if (!parsed.success) {
    const why = parsed.error.issues.map((i) => `${i.path.join('.') || 'args'}: ${i.message}`).join('; ');
    throw new ActionError(`invalid arguments for ${call.name}: ${why}`);
  }
  return { name: call.name, args: parsed.data, tier: s.tier(parsed.data) };
}

/**
 * Small models write numbers and booleans as strings ("5", "true"). When the setting that is
 * changed holds the other type and the text says exactly one value of it, take that value.
 */
export function typedCall(w: World, call: ActionCall): ActionCall {
  const a = (call.args ?? {}) as { flag?: unknown; service?: unknown; key?: unknown; value?: unknown };
  if (typeof a.value !== 'string') return call;
  const now =
    call.name === 'set_flag' ? w.flags[String(a.flag)] : call.name === 'set_config' ? w.services[a.service as ServiceId]?.config[String(a.key)] : undefined;
  const text = a.value.trim();
  if (typeof now === 'number' && /^\d+(\.\d+)?$/.test(text)) return { ...call, args: { ...call.args, value: Number(text) } };
  if (typeof now === 'boolean' && /^(true|false)$/.test(text)) return { ...call, args: { ...call.args, value: text === 'true' } };
  return call;
}

export interface ApplyResult extends ActionOutcome {
  name: ActionName;
  args: Record<string, unknown>;
  tier: Tier;
  /** True when this key had already been applied and nothing was done again. */
  replayed: boolean;
  appliedAt: number;
}

/**
 * Applies one action. With an idempotency key, a second call with the same key
 * returns the first result without touching the world again.
 */
export function applyAction(w: World, call: ActionCall, opts: { actor: string; key?: string }): ApplyResult {
  const v = validateAction(typedCall(w, call));
  if (opts.key && w.appliedOps[opts.key]) {
    const prior = w.appliedOps[opts.key]!;
    return { ...(prior.result as ApplyResult), replayed: true };
  }
  const s = ACTIONS[v.name] as unknown as ActionSpec<Record<string, unknown>>;
  const outcome = s.apply(w, v.args, opts.actor);
  const gap = w.modelGap;
  if (gap.state === 'armed' && outcome.undo) tripModelGap(w, actionKey(call), actionKey(outcome.undo));
  else if (gap.state === 'tripped' && actionKey(call) === gap.undo) clearModelGap(w);
  const result: ApplyResult = { ...outcome, name: v.name, args: v.args, tier: v.tier, replayed: false, appliedAt: w.t };
  if (opts.key) w.appliedOps[opts.key] = { t: w.t, action: v.name, result };
  return result;
}

export function describeAction(call: ActionCall): string {
  const a = call.args ?? {};
  const parts = Object.keys(a).map((k) => `${k}=${JSON.stringify(a[k])}`);
  return `${call.name}(${parts.join(', ')})`;
}

/** Stable identity of an action, used to deduplicate candidates and match runbooks. */
export function actionKey(call: ActionCall): string {
  const a = call.args ?? {};
  return `${call.name}:${Object.keys(a).sort().map((k) => `${k}=${String(a[k])}`).join(',')}`;
}

/** The catalog as it is shown to the model. */
export function actionCatalogText(): string {
  return PROPOSABLE.map((name) => {
    const s = ACTIONS[name] as unknown as ActionSpec<Record<string, unknown>>;
    const shape = (s.schema as unknown as z.ZodObject<z.ZodRawShape>).shape;
    const args = Object.keys(shape).join(', ');
    return `- ${name}(${args}): ${s.summary}`;
  }).join('\n');
}
