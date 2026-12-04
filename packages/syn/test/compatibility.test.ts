import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { InstanceRecordSchema } from '../src/instance-contracts.js'
import { instanceId, instanceNames } from '../src/instance-decide.js'
import { stateRoot } from '../src/state-adapters.js'

/**
 * Persisted instance identifiers and state discovery retain their current shape.
 */
await test('instance resource names retain the syn prefix and generation', () => {
  const id = instanceId('/tmp/example-worktree')
  const names = instanceNames(id, 3)
  assert.match(names.database, /^syn_[0-9a-f]{10}_g3$/)
  assert.match(names.namespace, /^syn-[0-9a-f]{10}-g3$/)
  assert.match(names.bucket, /^syn-[0-9a-f]{10}-g3$/)
  assert.match(names.redis, /^syn-[0-9a-f]{10}-redis$/)
})

await test('state discovery keeps the syn directory and environment variable', () => {
  assert.equal(stateRoot({ XDG_STATE_HOME: '/tmp/state' }), join('/tmp/state', 'syn'))
  assert.equal(stateRoot({}), join(homedir(), '.local/state', 'syn'))
  assert.equal(stateRoot({ SYN_STATE_DIR: '/tmp/custom' }), '/tmp/custom')
})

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
  }
  const parsed = InstanceRecordSchema.parse(record)
  assert.equal(parsed.names.database, 'syn_0123456789_g3')
  assert.equal(parsed.id, record.id)
})
