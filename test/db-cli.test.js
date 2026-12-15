import { test } from 'node:test';
import assert from 'node:assert/strict';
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
