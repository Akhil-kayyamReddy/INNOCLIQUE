// PostgreSQL access. Every request runs inside a transaction whose tenant/user
// context is set with set_config(..., is_local => true), which the RLS policies read.
import pg from 'pg';
import { config } from './config.js';

// Return NUMERIC as JS numbers (scores, money) and BIGINT counts as numbers.
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));
// DATE columns stay as 'YYYY-MM-DD' strings (no timezone shifting).
pg.types.setTypeParser(1082, (v) => v);

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: Number(process.env.DB_POOL_MAX || 10),
  idleTimeoutMillis: 30_000
});

pool.on('error', (err) => console.error('[db] idle client error', err.message));

// Booking requests already hold a request connection. Keep calendar updates
// short and independent so a rejected booking still records failed checks,
// and simultaneous searches cannot exhaust the pool waiting for one another.
const calendarPool = new pg.Pool({
  connectionString: config.databaseUrl, max: 4, idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 18000, allowExitOnIdle: true
});
calendarPool.on('error', (err) => console.error('[calendar] idle client error', err.message));
export const withCalendarTx = (tenantId,userId,fn) => withTx({tenantId,userId},fn,calendarPool);
export const closePools = () => Promise.all([pool.end(),calendarPool.end()]);

/**
 * Runs fn(db) in a transaction scoped to ctx.
 * ctx: { tenantId?, userId?, isSuperadmin?, system? }
 *  - system: true is used for bootstrap lookups (login, invite tokens) and the
 *    background worker; it sets app.is_superadmin so RLS allows cross-tenant reads.
 */
export async function withTx(ctx, fn, connections = pool) {
  const client = await connections.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `SELECT set_config('app.tenant_id', $1, true),
              set_config('app.user_id', $2, true),
              set_config('app.is_superadmin', $3, true)`,
      [ctx?.tenantId || '', ctx?.userId || '', ctx?.system || ctx?.isSuperadmin ? 'true' : 'false']
    );
    const db = wrap(client);
    const after = [];
    // Side effects that must only happen once the data is committed (SSE pushes, inline jobs).
    db.afterCommit = (cb) => after.push(cb);
    const result = await fn(db);
    await client.query('COMMIT');
    for (const cb of after) {
      try { await cb(); } catch (err) { console.error('[db] afterCommit hook failed:', err.message); }
    }
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export const withSystem = (fn) => withTx({ system: true }, fn);

/** Thin helpers on top of a pg client. */
function wrap(client) {
  return {
    client,
    query: (sql, params) => client.query(sql, params),
    async many(sql, params) {
      return (await client.query(sql, params)).rows;
    },
    async one(sql, params) {
      return (await client.query(sql, params)).rows[0] || null;
    },
    async val(sql, params) {
      const row = (await client.query(sql, params)).rows[0];
      return row ? Object.values(row)[0] : null;
    }
  };
}
