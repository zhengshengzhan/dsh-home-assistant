import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDockerScript } from '../docker.js';

const config = { container: 'homeassistant', configRoot: '/DSH_TEST/config', backupDir: '/DSH_TEST/backups', composeFile: '/DSH_TEST/compose.yaml', service: 'ha' };

test('Docker builders validate action, binding and backup IDs', () => {
  assert.throws(() => buildDockerScript(config, 'shell'), /Unknown/);
  assert.throws(() => buildDockerScript({ ...config, container: '-bad' }, 'backup'), /container/);
  assert.throws(() => buildDockerScript({ ...config, service: '' }, 'update'), /service/);
  assert.throws(() => buildDockerScript(config, 'restore', { backupId: '../bad' }), /backupId/);
  for (const action of ['inspect', 'logs', 'check', 'restart', 'backup', 'update', 'rollback', 'restore']) {
    const script = buildDockerScript(config, action, { backupId: 'a'.repeat(32) });
    assert.ok(script.startsWith("python3 - <<'DSH_HA_PY'\n"));
    assert.ok(script.endsWith('\nDSH_HA_PY\n'));
  }
});

test('generated remote Python passes filesystem and Docker fault simulations', () => {
  const folder = mkdtempSync(join(fileURLToPath(new URL('.', import.meta.url)), '.docker-fixtures-'));
  try {
    const fixtures = Object.fromEntries(['backup', 'restore', 'rollback', 'update'].map((action) => {
      const script = buildDockerScript(config, action, { backupId: 'a'.repeat(32) });
      return [action, script.slice(script.indexOf('\n') + 1, script.lastIndexOf('\nDSH_HA_PY\n'))];
    }));
    const fixtureFile = join(folder, 'scripts.json');
    writeFileSync(fixtureFile, JSON.stringify(fixtures));
    // inherit avoids named-pipe capture, which the Windows sandbox prohibits.
    const result = spawnSync(process.env.DSH_TEST_PYTHON || 'python3', [fileURLToPath(new URL('./docker-harness.py', import.meta.url)), fixtureFile], { stdio: 'inherit', shell: false });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, 'Python Docker fault simulations must all pass');
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
