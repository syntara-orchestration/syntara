import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TOOL_NAME } from '../src/instance-contracts.js';
import {
  InstanceRecordSchema,
  OWNER_LABEL,
  SHARED_NETWORK,
  SHARED_PREFIX,
  SPEC_LABEL,
} from '../src/instance-contracts.js';
import { instanceId, instanceNames } from '../src/instance-decide.js';
import { stateRoot } from '../src/state-adapters.js';

/**
 * The command, package, state directory, environment variables, ownership
 * labels, and resource names all use the `syn` name. There is no legacy
 * compatibility identifier.
 */
await test('the command and every persisted identifier use the syn name', () => {
  assert.equal(TOOL_NAME, 'syn');
  assert.equal(OWNER_LABEL, 'syn.owner');
  assert.equal(SPEC_LABEL, 'syn.spec');
  assert.equal(SHARED_NETWORK, 'syn-shared');
  assert.equal(SHARED_PREFIX, 'syn-shared-');

  const id = instanceId('/tmp/example-worktree');
  const names = instanceNames(id, 3);
  assert.match(names.database, /^syn_[0-9a-f]{10}_g3$/);
  assert.match(names.namespace, /^syn-[0-9a-f]{10}-g3$/);
  assert.match(names.bucket, /^syn-[0-9a-f]{10}-g3$/);
  assert.match(names.redis, /^syn-[0-9a-f]{10}-redis$/);
});

await test('state discovery keeps the syn directory and environment variable', () => {
  assert.equal(stateRoot({ XDG_STATE_HOME: '/tmp/state' }), join('/tmp/state', 'syn'));
  assert.equal(stateRoot({}), join(homedir(), '.local/state', 'syn'));
  assert.equal(stateRoot({ SYN_STATE_DIR: '/tmp/custom' }), '/tmp/custom');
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
    lastError: null,
  };
  const parsed = InstanceRecordSchema.parse(record);
  assert.equal(parsed.names.database, 'syn_0123456789_g3');
  assert.equal(parsed.id, record.id);
});
