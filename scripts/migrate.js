// Applies db/migrations/*.sql in filename order, recording each in schema_migrations.
// Usage: node scripts/migrate.js [--reset]   (--reset drops all app tables first; dev/test only)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { config } from '../src/config.js';

const checksum = sql => crypto.createHash('sha256').update(sql).digest('hex');

// Historical runs hashed the bytes on disk, including Git's platform line endings.
// Accept either form without rewriting the stored history.
export function matchesMigration(sql, recorded) {
  if (checksum(sql) === recorded) return true;
  const lf = sql.replace(/\r\n/g, '\n');
  return checksum(lf) === recorded || checksum(lf.replace(/\n/g, '\r\n')) === recorded;
}

export async function migrate({ reset = false, url = config.migrationDatabaseUrl, log = console.log } = {}) {
  if (reset) {
    const target = new URL(url);
    if (!['127.0.0.1', 'localhost', '[::1]', 'db'].includes(target.hostname) ||
        !/^\/innoclique(?:_dev|_test)?$/.test(target.pathname) || [...target.searchParams.keys()].some(k => k !== 'sslmode')) {
      throw new Error('Schema reset requires a local disposable Innoclique database.');
    }
  }
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    if (reset) {
      if (config.isProd) throw new Error('--reset is disabled in production');
      log('Resetting schema "public"...');
      // Keep extensions (created by a superuser in setup); drop everything else we own.
      await client.query(`
        DO $$ DECLARE r RECORD; BEGIN
          FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
            EXECUTE format('DROP TABLE IF EXISTS %I CASCADE', r.tablename);
          END LOOP;
          FOR r IN SELECT p.oid::regprocedure AS sig FROM pg_proc p
                   JOIN pg_namespace n ON n.oid = p.pronamespace
                   LEFT JOIN pg_depend d ON d.objid = p.oid AND d.deptype = 'e'
                   WHERE n.nspname = 'public' AND d.objid IS NULL LOOP
            EXECUTE format('DROP FUNCTION IF EXISTS %s CASCADE', r.sig);
          END LOOP;
        END $$;`);
    }
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    const dir = path.join(config.root, 'db', 'migrations');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    const { rows } = await client.query('SELECT filename, checksum FROM schema_migrations');
    const applied = new Map(rows.map((r) => [r.filename, r.checksum]));
    for (const file of files) {
      const sql = fs.readFileSync(path.join(dir, file), 'utf8');
      if (applied.has(file)) {
        if (!matchesMigration(sql, applied.get(file))) log(`! ${file} changed after it was applied (checksum mismatch) — not re-running`);
        continue;
      }
      log(`→ applying ${file}`);
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)', [file, checksum(sql)]);
    }
    log('Migrations up to date.');
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  migrate({ reset: process.argv.includes('--reset') }).catch((e) => { console.error(e.message); process.exit(1); });
}
