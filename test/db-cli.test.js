import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

for (const script of ['migrate', 'seed']) {
  test(`${script} CLI reports a malformed database URL instead of silently exiting`, () => {
    const entry = fileURLToPath(new URL(`../scripts/${script}.js`, import.meta.url));
    const result = spawnSync(process.execPath, [entry], {
      env: { ...process.env, NODE_ENV: 'test', MIGRATION_DATABASE_URL: 'postgres://[invalid' },
      encoding: 'utf8', timeout: 10000
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /invalid url/i);
  });
}

test('destructive CLI operations reject non-demo targets before connecting', () => {
  for (const script of ['migrate','seed']) {
    const entry = fileURLToPath(new URL('../scripts/'+script+'.js', import.meta.url));
    const result = spawnSync(process.execPath,[entry,'--reset'],{
      env:{...process.env,NODE_ENV:'development',MIGRATION_DATABASE_URL:'postgres://127.0.0.1:1/customer_data'},
      encoding:'utf8',timeout:10000
    });
    assert.equal(result.status,1);
    assert.match(result.stderr,/requires a local/i);
  }
});

test('migration history accepts LF and CRLF but still detects changed SQL', async () => {
  const { matchesMigration } = await import('../scripts/migrate.js');
  const hash = sql => createHash('sha256').update(sql).digest('hex');
  const lf = '-- example\nSELECT 1;\n';
  const win = lf.replace(/\n/g, '\r\n');
  assert.ok(matchesMigration(lf, hash(win)));
  assert.ok(matchesMigration(win, hash(lf)));
  assert.ok(matchesMigration(win, hash(win)));
  assert.equal(matchesMigration(lf.replace('1','2'), hash(win)), false);
});
