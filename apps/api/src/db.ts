import pg from 'pg';
import 'dotenv/config';

const { Pool } = pg;

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000
});

/** Anything that can run a query: the pool or a transaction client. */
export type Db = { query: (text: string, params?: any[]) => Promise<{ rows: any[]; rowCount: number | null }> };

export async function query<T = any>(text: string, params: unknown[] = [], db: Db = pool as unknown as Db): Promise<T[]> {
  const result = await db.query(text, params as any[]);
  return result.rows as T[];
}

/** Run `fn` inside a transaction. Rolls back on any thrown error. */
export async function withTx<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client as unknown as Db);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* connection already broken */ }
    throw e;
  } finally {
    client.release();
  }
}

export function dbConfigured() {
  return Boolean(process.env.DATABASE_URL);
}
