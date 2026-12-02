import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { acquireWriterLock } from '../src/qa-run/store.js';

await test('a lock left by a dead process is reclaimed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'qa-store-lock-'));
  const lock = join(directory, 'writer.lock');
  try {
    const finished = spawnSync(process.execPath, ['-e', '']);
    assert.equal(finished.status, 0);
    writeFileSync(lock, String(finished.pid), { mode: 0o600 });
    const fd = acquireWriterLock(lock);
    try {
      writeFileSync(fd, String(process.pid), { flush: true });
    } finally {
      closeSync(fd);
    }
    assert.equal((await readFile(lock, 'utf8')).trim(), String(process.pid));
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

await test('a lock held by a live process is refused', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'qa-store-lock-live-'));
  const lock = join(directory, 'writer.lock');
  try {
    writeFileSync(lock, String(process.pid), { mode: 0o600 });
    assert.throws(() => acquireWriterLock(lock), /locked by another process/);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

await test('an empty or corrupt lock is treated as stale', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'qa-store-lock-corrupt-'));
  const lock = join(directory, 'writer.lock');
  try {
    writeFileSync(lock, 'not-a-pid', { mode: 0o600 });
    const fd = acquireWriterLock(lock);
    closeSync(fd);
    assert.equal((await readFile(lock, 'utf8')).length, 0);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});
