import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TOOL_NAME } from '../src/compat-contracts.js';
import { InstanceRecordSchema, OWNER_LABEL, SHARED_NETWORK, SHARED_PREFIX, SPEC_LABEL } from '../src/instance-contracts.js';
import { instanceId, instanceNames } from '../src/instance-decide.js';
import { stateRoot } from '../src/state-adapters.js';

/**
 * These names are compatibility contracts with existing user state. The
 * supported product name is `syn`, but persisted identifiers must keep the
 * historical `syn2` spelling until a separate migration rewrites them.
 */
await test('the supported name is syn while persisted identifiers stay syn2', () => {
  assert.equal(TOOL_NAME, 'syn');
  assert.equal(OWNER_LABEL, 'syn2.owner');
  assert.equal(SPEC_LABEL, 'syn2.spec');
  assert.equal(SHARED_NETWORK, 'syn2-shared');
  assert.equal(SHARED_PREFIX, 'syn2-shared-');

  const id = instanceId('/tmp/example-worktree');
  const names = instanceNames(id, 3);
  assert.match(names.database, /^syn2_[0-9a-f]{10}_g3$/);
  assert.match(names.namespace, /^syn2-[0-9a-f]{10}-g3$/);
  assert.match(names.bucket, /^syn2-[0-9a-f]{10}-g3$/);
  assert.match(names.redis, /^syn2-[0-9a-f]{10}-redis$/);
});

await test('state discovery keeps the syn2 directory and environment variable', () => {
  assert.equal(stateRoot({ XDG_STATE_HOME: '/tmp/state' }), join('/tmp/state', 'syn2'));
  assert.equal(stateRoot({}), join(homedir(), '.local/state', 'syn2'));
  assert.equal(stateRoot({ SYN2_STATE_DIR: '/tmp/custom' }), '/tmp/custom');
});

await test('representative existing instance records still parse', () => {
  const record = {
    schemaVersion: 2,
    id: '0123456789',
    branch: 'feature/example',
    worktree: '/tmp/example-worktree',
    mode: 'full',
    options: { storybook: false, mcp: false },
    slot: 4,
    generation: 3,
    ports: { api: 42040, ui: 42041, redis: 42042, mock: 42043, storybook: 42044 },
    names: instanceNames('0123456789', 3),
    connection: 'podman-machine-default',
    state: 'stopped',
    processes: {},
    updatedAt: '2025-01-02T03:04:05.000Z',
    lastError: null
  };
  const parsed = InstanceRecordSchema.parse(record);
  assert.equal(parsed.names.database, 'syn2_0123456789_g3');
  assert.equal(parsed.id, record.id);
});
