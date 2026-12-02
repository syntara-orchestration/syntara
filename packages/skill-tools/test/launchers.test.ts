import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(packageRoot, '..', '..');

for (const launcher of ['qa-plan', 'qa-run'] as const) {
  await test(`the ${launcher} launcher works through a symlink on PATH`, async () => {
    const link = join(await mkdtemp(join(tmpdir(), `syn-${launcher}-launcher-`)), launcher);
    await symlink(join(repoRoot, 'bin', launcher), link);
    try {
      const result = spawnSync(link, ['help'], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, launcher === 'qa-plan' ? /"help":"Usage:/ : /Usage:/);
    } finally {
      await rm(dirname(link), { force: true, recursive: true });
    }
  });
}
