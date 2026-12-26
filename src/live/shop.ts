/**
 * A small real service to rehearse on: an HTTP server, a SQLite file, a pool of
 * database connections and a worker that drains a queue. It runs as its own
 * process and knows nothing about Dryrun.
 *
 * The releases differ the way releases differ in life. 1.4.0 and 1.5.0 each carry
 * an ordinary mistake, and nothing here pretends to fail: the errors, the slow
 * query and the stuck queue are what these lines of code really do.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface ShopConfig {
  release: string;
  /** Releases that ran before the current one, oldest first. */
  history: string[];
  pool_size: number;
  acquire_timeout_ms: number;
}

export const RELEASES: Record<string, string> = {
  '1.3.2': 'Search by category',
  '1.4.0': 'Search: stream large results instead of loading them',
  '1.5.0': 'Checkout: coupons',
};

/** Hands out database connections and makes callers wait when none is free. */
class Pool {
  private readonly free: DatabaseSync[] = [];
  private readonly waiting: { give: (db: DatabaseSync) => void; timer: NodeJS.Timeout }[] = [];

  constructor(
    file: string,
    readonly size: number,
    private readonly timeoutMs: number,
  ) {
    for (let i = 0; i < size; i++) this.free.push(open(file));
  }

  acquire(): Promise<DatabaseSync> {
    const db = this.free.pop();
    if (db) return Promise.resolve(db);
    return new Promise((give, fail) => {
      const entry = {
        give,
        timer: setTimeout(() => {
          this.waiting.splice(this.waiting.indexOf(entry), 1);
          fail(new Error(`no database connection within ${this.timeoutMs}ms (pool of ${this.size})`));
        }, this.timeoutMs),
      };
      this.waiting.push(entry);
    });
  }

  release(db: DatabaseSync): void {
    const next = this.waiting.shift();
    if (!next) {
      this.free.push(db);
      return;
    }
    clearTimeout(next.timer);
    next.give(db);
  }

  get inUse(): number {
    return this.size - this.free.length;
  }
}

function open(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 2000');
  return db;
}

type Handler = (ctx: { pool: Pool; url: URL; body: string; res: ServerResponse }) => Promise<void>;

/** Lets other requests run, as waiting for the network does in a service with a remote database. */
const yieldToOthers = () => new Promise<void>((r) => setTimeout(r, 2));

function json(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
}

const browse: Handler = async ({ pool, url, res }) => {
  const db = await pool.acquire();
  try {
    const page = Number(url.searchParams.get('page') ?? 0);
    const rows = db.prepare('SELECT id, title, price FROM products WHERE id > ? ORDER BY id LIMIT 20').all(page * 20);
    await yieldToOthers();
    json(res, 200, rows);
  } finally {
    pool.release(db);
  }
};

const COUNT_SQL = 'SELECT count(*) AS n FROM products WHERE category = ?';
const SEARCH_SQL = 'SELECT id, title, price FROM products WHERE category = ? ORDER BY price LIMIT 50';
const countOf = (db: DatabaseSync, category: string) => (db.prepare(COUNT_SQL).get(category) as { n: number }).n;

const searchV132: Handler = async ({ pool, url, res }) => {
  const db = await pool.acquire();
  try {
    const category = url.searchParams.get('category') ?? '';
    const page = { total: countOf(db, category), items: db.prepare(SEARCH_SQL).all(category) };
    await yieldToOthers();
    json(res, 200, page);
  } finally {
    pool.release(db);
  }
};

const searchV140: Handler = async ({ pool, url, res }) => {
  const db = await pool.acquire();
  const category = url.searchParams.get('category') ?? '';
  const total = countOf(db, category);
  if (total === 0) return json(res, 200, { total, items: [] });
  res.writeHead(200, { 'content-type': 'application/json' });
  res.write(`{"total":${total},"items":[`);
  let first = true;
  for (const row of db.prepare(SEARCH_SQL).iterate(category)) {
    res.write((first ? '' : ',') + JSON.stringify(row));
    first = false;
  }
  await yieldToOthers();
  res.end(']}');
  pool.release(db);
};

interface Order {
  product: number;
  quantity: number;
  coupon: { code: string } | null;
}

const checkoutV132: Handler = async ({ pool, body, res }) => {
  const order = JSON.parse(body) as Order;
  await enqueue(pool, { product: order.product, quantity: order.quantity });
  json(res, 201, { ok: true });
};

const checkoutV150: Handler = async ({ pool, body, res }) => {
  const order = JSON.parse(body) as Order;
  const code = order.coupon!.code.trim().toUpperCase();
  await enqueue(pool, { product: order.product, quantity: order.quantity, code });
  json(res, 201, { ok: true });
};

async function enqueue(pool: Pool, order: Record<string, unknown>): Promise<void> {
  const db = await pool.acquire();
  try {
    db.prepare('INSERT INTO queue (payload) VALUES (?)').run(JSON.stringify(order));
    await yieldToOthers();
  } finally {
    pool.release(db);
  }
}

const ROUTES: Record<string, { search: Handler; checkout: Handler }> = {
  '1.3.2': { search: searchV132, checkout: checkoutV132 },
  '1.4.0': { search: searchV140, checkout: checkoutV132 },
  // Cut from a branch that did not have the new search yet.
  '1.5.0': { search: searchV132, checkout: checkoutV150 },
};

/** Ships queued orders in order. An order it cannot read stays at the head and is tried again. */
function startWorker(db: DatabaseSync): void {
  const head = db.prepare('SELECT id, payload FROM queue ORDER BY id LIMIT 1');
  const ship = db.prepare('INSERT INTO shipments (product, quantity) VALUES (?, ?)');
  const done = db.prepare('DELETE FROM queue WHERE id = ?');
  const failed = db.prepare('UPDATE queue SET attempts = attempts + 1, last_error = ? WHERE id = ?');
  setInterval(() => {
    for (let i = 0; i < 20; i++) {
      const row = head.get() as { id: number; payload: string } | undefined;
      if (!row) return;
      try {
        const order = JSON.parse(row.payload) as { product?: number; quantity?: number };
        if (order.product === undefined) throw new TypeError("order has no 'product'");
        ship.run(order.product, order.quantity ?? 1);
        done.run(row.id);
      } catch (e) {
        failed.run((e as Error).message, row.id);
        return;
      }
    }
  }, 100);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (c: Buffer) => (s += c.toString()));
    req.on('end', () => resolve(s));
    req.on('error', reject);
  });
}

/** Creates the database of a new shop. */
export function createShopDb(file: string, products: number): void {
  const db = open(file);
  db.exec(`
    CREATE TABLE products (id INTEGER PRIMARY KEY, title TEXT, category TEXT, price INTEGER, description TEXT);
    CREATE TABLE queue (id INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT, attempts INTEGER DEFAULT 0, last_error TEXT);
    CREATE TABLE dead_letters (id INTEGER PRIMARY KEY, payload TEXT);
    CREATE TABLE shipments (id INTEGER PRIMARY KEY AUTOINCREMENT, product INTEGER, quantity INTEGER);
    CREATE TABLE changes (key TEXT PRIMARY KEY, action TEXT, detail TEXT);
  `);
  db.exec('BEGIN');
  const add = db.prepare('INSERT INTO products VALUES (?, ?, ?, ?, ?)');
  for (let i = 1; i <= products; i++) add.run(i, `Item ${i}`, `cat-${i % 5000}`, 500 + (i % 9000), `Plain description of item ${i}. `.repeat(3));
  db.exec('COMMIT');
  db.exec('CREATE INDEX products_category_idx ON products (category)');
  db.close();
}

/** Runs the shop in this process. Everything it needs is in `dir`: shop.db and config.json. */
function serve(dir: string, port: number): void {
  const config = JSON.parse(readFileSync(path.join(dir, 'config.json'), 'utf8')) as ShopConfig;
  const file = path.join(dir, 'shop.db');
  const pool = new Pool(file, config.pool_size, config.acquire_timeout_ms);
  const own = open(file);
  const route = ROUTES[config.release]!;
  const depth = own.prepare('SELECT count(*) AS n FROM queue');
  startWorker(open(file));

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://shop');
    const handle = async () => {
      if (url.pathname === '/browse') return browse({ pool, url, body: '', res });
      if (url.pathname === '/search') return route.search({ pool, url, body: '', res });
      if (url.pathname === '/checkout' && req.method === 'POST') return route.checkout({ pool, url, body: await readBody(req), res });
      if (url.pathname === '/stats') return json(res, 200, { release: config.release, pool_size: pool.size, connections_in_use: pool.inUse, queue_depth: (depth.get() as { n: number }).n });
      json(res, 404, { error: 'not found' });
    };
    handle().catch((e: Error) => {
      process.stderr.write(`${e.name}: ${e.message}\n`);
      if (!res.headersSent) json(res, 500, { error: e.message });
      else res.end();
    });
  });
  server.listen(port, '127.0.0.1', () => process.stdout.write('ready\n'));
  process.on('SIGTERM', () => process.exit(0));
}

if (process.env.SHOP_DIR && process.env.SHOP_PORT) serve(process.env.SHOP_DIR, Number(process.env.SHOP_PORT));
