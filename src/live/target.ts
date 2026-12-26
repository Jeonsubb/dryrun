/**
 * One running instance of the shop: a directory with its database and its
 * configuration, and a process that serves it. Production is one of these, and so
 * is every copy.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { constants, copyFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { ActionCall, Tier } from '../world/actions.js';
import { RELEASES, createShopDb, type ShopConfig } from './shop.js';

const SHOP = path.join(path.dirname(fileURLToPath(import.meta.url)), 'shop.js');
const INDEX = 'products_category_idx';

export interface LiveResult {
  detail: string;
  undo: ActionCall | null;
}

/** Same names and tiers as in the simulator's catalog, for the things this shop can do. */
export const LIVE_TIERS: Record<string, Tier> = {
  restart_service: 1,
  rollback_deploy: 1,
  deploy_version: 2,
  set_config: 1,
  create_index: 2,
  drop_index: 2,
  quarantine_message: 1,
  requeue_message: 2,
};

export class Target {
  private child: ChildProcess | null = null;

  constructor(
    readonly dir: string,
    readonly port: number,
  ) {}

  static create(dir: string, port: number, products: number): Target {
    mkdirSync(dir, { recursive: true });
    createShopDb(path.join(dir, 'shop.db'), products);
    const t = new Target(dir, port);
    t.config = { release: '1.3.2', history: [], pool_size: 8, acquire_timeout_ms: 300 };
    return t;
  }

  get config(): ShopConfig {
    return JSON.parse(readFileSync(path.join(this.dir, 'config.json'), 'utf8')) as ShopConfig;
  }
  set config(c: ShopConfig) {
    writeFileSync(path.join(this.dir, 'config.json'), JSON.stringify(c, null, 1));
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }
  get dbMb(): number {
    return Math.round(statSync(path.join(this.dir, 'shop.db')).size / 1e6);
  }

  start(): Promise<void> {
    const child = spawn(process.execPath, [SHOP], { env: { ...process.env, SHOP_DIR: this.dir, SHOP_PORT: String(this.port), NODE_NO_WARNINGS: '1' }, stdio: ['ignore', 'pipe', 'ignore'] });
    this.child = child;
    return new Promise((ready, fail) => {
      child.stdout!.once('data', () => ready());
      child.once('exit', (code) => fail(new Error(`the shop on port ${this.port} exited with code ${code} before it was ready`)));
    });
  }

  stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null) return Promise.resolve();
    return new Promise((gone) => {
      child.once('exit', () => gone());
      child.kill('SIGTERM');
    });
  }

  /** Opens the database from outside, as a migration tool would. */
  private sql<T>(fn: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(path.join(this.dir, 'shop.db'));
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      return fn(db);
    } finally {
      db.close();
    }
  }

  /**
   * Copies this instance while it keeps running: a consistent snapshot of the
   * database and the configuration. What the process has in memory is not copied.
   */
  copyTo(dirs: string[], firstPort: number): Target[] {
    const [first, ...rest] = dirs;
    mkdirSync(first!, { recursive: true });
    this.sql((db) => db.prepare('VACUUM INTO ?').run(path.join(first!, 'shop.db')));
    for (const d of rest) {
      mkdirSync(d, { recursive: true });
      copyFileSync(path.join(first!, 'shop.db'), path.join(d, 'shop.db'), constants.COPYFILE_FICLONE);
    }
    return dirs.map((d, i) => {
      const t = new Target(d, firstPort + i);
      t.config = this.config;
      return t;
    });
  }

  remove(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }

  /** What the catalog offers right now: every action that could be tried on this instance. */
  candidates(): ActionCall[] {
    const c = this.config;
    const { stuck, indexed } = this.sql((db) => ({
      stuck: db.prepare('SELECT id FROM queue WHERE attempts > 0 ORDER BY id LIMIT 1').get() as { id: number } | undefined,
      indexed: db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(INDEX) !== undefined,
    }));
    return [
      { name: 'restart_service', args: { service: 'shop' } },
      ...(c.history.length > 0 ? [{ name: 'rollback_deploy', args: { service: 'shop' } }] : []),
      { name: 'set_config', args: { service: 'shop', key: 'pool_size', value: c.pool_size * 2 } },
      ...(indexed ? [] : [{ name: 'create_index', args: { index: INDEX } }]),
      ...(stuck ? [{ name: 'quarantine_message', args: { queue: 'orders', message_id: String(stuck.id) } }] : []),
    ];
  }

  /** Applies one action for real. The same key never takes effect twice. */
  async apply(call: ActionCall, key: string): Promise<LiveResult> {
    const seen = this.sql((db) => db.prepare('SELECT detail FROM changes WHERE key = ?').get(key) as { detail: string } | undefined);
    if (seen) return JSON.parse(seen.detail) as LiveResult;
    const result = await this.run(call);
    this.sql((db) => db.prepare('INSERT INTO changes VALUES (?, ?, ?)').run(key, call.name, JSON.stringify(result)));
    return result;
  }

  private async run(call: ActionCall): Promise<LiveResult> {
    const c = this.config;
    const a = call.args;
    const reconfigure = async (next: ShopConfig) => {
      this.config = next;
      await this.stop();
      await this.start();
    };
    switch (call.name) {
      case 'restart_service':
        await reconfigure(c);
        return { detail: 'process restarted', undo: null };
      case 'rollback_deploy': {
        const previous = c.history[c.history.length - 1];
        if (!previous) throw new Error('there is no earlier release');
        await reconfigure({ ...c, release: previous, history: c.history.slice(0, -1) });
        return { detail: `release ${c.release} -> ${previous}`, undo: { name: 'deploy_version', args: { service: 'shop', version: c.release } } };
      }
      case 'deploy_version': {
        const version = String(a.version);
        if (!(version in RELEASES)) throw new Error(`there is no release ${version}`);
        await reconfigure({ ...c, release: version, history: [...c.history, c.release] });
        return { detail: `release ${c.release} -> ${version}`, undo: { name: 'rollback_deploy', args: { service: 'shop' } } };
      }
      case 'set_config': {
        const k = a.key as 'pool_size' | 'acquire_timeout_ms';
        await reconfigure({ ...c, [k]: Number(a.value) });
        return { detail: `${k} ${c[k]} -> ${String(a.value)}`, undo: { name: 'set_config', args: { service: 'shop', key: k, value: c[k] } } };
      }
      case 'create_index':
        this.sql((db) => db.exec(`CREATE INDEX ${INDEX} ON products (category)`));
        return { detail: `index ${INDEX} built`, undo: { name: 'drop_index', args: { index: INDEX } } };
      case 'drop_index':
        this.sql((db) => db.exec(`DROP INDEX ${INDEX}`));
        return { detail: `index ${INDEX} dropped`, undo: { name: 'create_index', args: { index: INDEX } } };
      case 'quarantine_message':
      case 'requeue_message': {
        const [from, to] = call.name === 'quarantine_message' ? ['queue', 'dead_letters'] : ['dead_letters', 'queue'];
        const id = Number(a.message_id);
        this.sql((db) => {
          db.exec('BEGIN IMMEDIATE');
          db.prepare(`INSERT INTO ${to} (id, payload) SELECT id, payload FROM ${from} WHERE id = ?`).run(id);
          db.prepare(`DELETE FROM ${from} WHERE id = ?`).run(id);
          db.exec('COMMIT');
        });
        return { detail: `order ${id} moved from ${from} to ${to}`, undo: { name: call.name === 'quarantine_message' ? 'requeue_message' : 'quarantine_message', args: a } };
      }
      default:
        throw new Error(`the shop has no action ${call.name}`);
    }
  }

  /** Puts a message into the queue that the worker cannot read, as a buggy client would. */
  enqueueBroken(): void {
    this.sql((db) => db.prepare('INSERT INTO queue (payload) VALUES (?)').run('{"quantity":1}'));
  }
}
