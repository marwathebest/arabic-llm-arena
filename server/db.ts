// A small stand-in for Cloudflare D1, with only the calls src/index.ts uses:
// prepare(sql).bind(...).first() / .all() / .run(), and batch([...]).
// Postgres when DATABASE_URL is set (Render), otherwise SQLite via node:sqlite.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

type Row = Record<string, unknown>;
type Result = { rows: Row[]; changes: number };
interface Backend {
  query(sql: string, params: unknown[]): Promise<Result>;
  /** Runs the statements in order, in one transaction. */
  batch(list: { sql: string; params: unknown[] }[]): Promise<Result[]>;
}

const wrap = (r: Result) => ({ results: r.rows, success: true, meta: { changes: r.changes } });

class Statement {
  db: Backend;
  sql: string;
  params: unknown[];
  constructor(db: Backend, sql: string, params: unknown[] = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }
  bind(...params: unknown[]) {
    return new Statement(this.db, this.sql, params);
  }
  async all<T = Row>() {
    return wrap(await this.db.query(this.sql, this.params)) as { results: T[]; success: boolean; meta: { changes: number } };
  }
  async first<T = Row>(): Promise<T | null> {
    const r = await this.db.query(this.sql, this.params);
    return (r.rows[0] as T) ?? null;
  }
  async run() {
    return this.all();
  }
}

class Database {
  backend: Backend;
  constructor(backend: Backend) {
    this.backend = backend;
  }
  prepare(sql: string) {
    return new Statement(this.backend, sql);
  }
  async batch(statements: Statement[]) {
    const results = await this.backend.batch(statements.map((s) => ({ sql: s.sql, params: s.params })));
    return results.map(wrap);
  }
}

const SCHEMA = readFileSync(resolve(import.meta.dirname, '../migrations/0001_init.sql'), 'utf8');

export async function openDatabase(): Promise<Database> {
  return new Database(process.env.DATABASE_URL ? await postgres(process.env.DATABASE_URL) : await sqlite());
}

async function postgres(url: string): Promise<Backend> {
  const { default: pg } = await import('pg');
  // COUNT() and BIGINT come back as strings by default; the Worker expects numbers.
  pg.types.setTypeParser(20, (v: string) => Number(v));
  pg.types.setTypeParser(1700, (v: string) => Number(v));
  const pool = new pg.Pool({ connectionString: url, ssl: url.includes('localhost') ? false : { rejectUnauthorized: false } });

  // Same schema as the D1 migration, with BIGINT for millisecond timestamps.
  const schema = SCHEMA.replace(/CREATE TABLE /g, 'CREATE TABLE IF NOT EXISTS ')
    .replace(/CREATE INDEX /g, 'CREATE INDEX IF NOT EXISTS ')
    .replace(/(created_at|voted_at)(\s+)INTEGER/g, '$1$2BIGINT')
    .replace(/\bREAL\b/g, 'DOUBLE PRECISION');
  await pool.query(schema);

  const toPg = (sql: string) => {
    let n = 0;
    // D1 accepts both ? and ?NNN; Postgres wants $NNN.
    return sql.replace(/\?(\d+)?/g, (_m, num) => `$${num ?? ++n}`);
  };
  return {
    async query(sql, params) {
      const r = await pool.query(toPg(sql), params);
      return { rows: r.rows, changes: r.rowCount ?? 0 };
    },
    async batch(list) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out: Result[] = [];
        for (const { sql, params } of list) {
          const r = await client.query(toPg(sql), params);
          out.push({ rows: r.rows, changes: r.rowCount ?? 0 });
        }
        await client.query('COMMIT');
        return out;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  };
}

async function sqlite(): Promise<Backend> {
  const { DatabaseSync } = await import('node:sqlite');
  const file = process.env.SQLITE_PATH || resolve(import.meta.dirname, '../arena.sqlite');
  const db = new DatabaseSync(file);
  db.exec(SCHEMA.replace(/CREATE TABLE /g, 'CREATE TABLE IF NOT EXISTS ').replace(/CREATE INDEX /g, 'CREATE INDEX IF NOT EXISTS '));
  const run = (sql: string, params: unknown[]): Result => {
    const stmt = db.prepare(sql);
    if (/^\s*(SELECT|WITH)/i.test(sql)) return { rows: stmt.all(...(params as any[])) as Row[], changes: 0 };
    return { rows: [], changes: Number(stmt.run(...(params as any[])).changes) };
  };
  return {
    async query(sql, params) {
      return run(sql, params);
    },
    async batch(list) {
      // node:sqlite is synchronous, so nothing else can run inside this transaction.
      db.exec('BEGIN');
      try {
        const out = list.map(({ sql, params }) => run(sql, params));
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  };
}
