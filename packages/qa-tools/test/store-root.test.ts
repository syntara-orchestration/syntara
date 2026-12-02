import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultRunRoot } from '../src/qa-run/store.js';

await test('QA run state defaults under the checkout git directory', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'qa-run-root-'));
  try {
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: directory }).status, 0);
    assert.equal(defaultRunRoot(directory), join(directory, '.git', 'qa-runs'));
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});
