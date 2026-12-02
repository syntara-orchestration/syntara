import assert from 'node:assert/strict';
import test from 'node:test';
import {
  INSTANCE_PORT_STRIDE,
  LOCK_PORT_BASE,
  LOCK_PORT_COUNT,
  MAX_SLOTS,
  NamesSchema,
  OWNER_LABEL,
  SHARED_PORTS,
  SPEC_LABEL,
} from '../src/instance-contracts.js';
import type { ComposeService, ContainerSpec } from '../src/instance-decide.js';
import {
  buildPlan,
  composeValue,
  containerPlan,
  firstFreeSlot,
  hostCommand,
  instanceId,
  instanceNames,
  interpolate,
  lockPort,
  pollerPids,
  processEnvironment,
  slotPorts,
} from '../src/instance-decide.js';

await test('instance identity is stable per path and names satisfy the persisted schema', () => {
  const id = instanceId('/work/syntara-feature');
  assert.match(id, /^[0-9a-f]{10}$/);
  assert.equal(instanceId('/work/syntara-feature'), id);
  assert.notEqual(instanceId('/work/syntara-other'), id);
  const names = instanceNames(id, 3);
  assert.equal(NamesSchema.safeParse(names).success, true);
  assert.notEqual(instanceNames(id, 4).database, names.database, 'a new generation never reattaches old data');
  assert.equal(instanceNames(id, 4).redis, names.redis);
});

await test('slots allocate the lowest free slot and never overlap ports', () => {
  assert.equal(firstFreeSlot(new Set()), 0);
  assert.equal(firstFreeSlot(new Set([0, 1, 3])), 2);
  assert.equal(firstFreeSlot(new Set(Array.from({ length: MAX_SLOTS }, (_, slot) => slot))), null);
  const all = Array.from({ length: MAX_SLOTS }, (_, slot) => Object.values(slotPorts(slot))).flat();
  assert.equal(new Set(all).size, all.length, 'no two slots share a port');
  assert.ok(Object.values(slotPorts(0)).length <= INSTANCE_PORT_STRIDE);
  const reserved = [
    ...Object.values(SHARED_PORTS),
    ...Array.from({ length: LOCK_PORT_COUNT }, (_, offset) => LOCK_PORT_BASE + offset),
  ];
  assert.deepEqual(
    all.filter((port) => reserved.includes(port)),
    [],
    'slot ports never reach shared or lock ports',
  );
});

await test('interpolation follows Compose variable semantics', () => {
  const variables = new Map([
    ['SET', 'value'],
    ['EMPTY', ''],
  ]);
  assert.equal(interpolate('${SET}', variables), 'value');
  assert.equal(interpolate('${MISSING}', variables), '');
  assert.equal(interpolate('${MISSING:-fallback}', variables), 'fallback');
  assert.equal(interpolate('${MISSING-fallback}', variables), 'fallback');
  assert.equal(interpolate('${EMPTY:-fallback}', variables), 'fallback', ':- treats empty as unset');
  assert.equal(interpolate('${EMPTY-fallback}', variables), '', '- keeps an empty value');
  assert.equal(interpolate('cost $$5 ${SET}', variables), 'cost $5 value');
  assert.equal(interpolate('$SET:5432 $MISSING.', variables), 'value:5432 .', 'unbraced names are resolved');
  assert.equal(interpolate('${SET:+alt}|${EMPTY:+alt}|${EMPTY+alt}|${MISSING+alt}', variables), 'alt||alt|');
  assert.equal(
    interpolate('${MISSING:?required}', variables),
    '${MISSING:?required}',
    'required forms are left for the caller',
  );
  const service: ComposeService = { environment: ['A=${SET:-x}', 'B'] };
  assert.equal(composeValue(service, 'A', variables), 'value');
  assert.equal(composeValue(service, 'B', variables), null);
  assert.equal(composeValue(service, 'C', variables), null);
});

function spec(service: ComposeService, owner = 'shared'): ContainerSpec {
  return {
    name: 'syn-shared-database',
    service,
    network: 'syn-shared',
    alias: 'database',
    variables: new Map([['APP_DB_PORT', '41432']]),
    sharedDirectory: '/state/shared',
    owner,
  };
}

await test('container plans translate Compose services and label ownership', () => {
  const plan = containerPlan(
    spec({
      image: 'postgres:${PG_VERSION:-16}',
      ports: ['${APP_DB_PORT}:5432'],
      environment: { POSTGRES_PASSWORD: 'secret', UNSET: null },
      volumes: [
        'pgdata:/var/lib/postgresql/data',
        './backend/.secrets/certs/ca.crt:/certs/ca.crt:ro',
        '/abs/init.sql:/init.sql',
      ],
      healthcheck: { test: ['CMD', 'pg_isready'] },
      command: 'sh -c "postgres -c fsync=off"',
    }),
  );
  assert.ok(plan.kind === 'ok');
  assert.equal(plan.image, 'postgres:16');
  const args = plan.args.join(' ');
  assert.match(args, /-p 41432:5432/);
  assert.match(args, /-e POSTGRES_PASSWORD=secret/);
  assert.doesNotMatch(args, /UNSET/);
  assert.match(args, /-v syn-shared-pgdata:\/var\/lib\/postgresql\/data/);
  assert.match(args, /-v \/state\/shared\/certs\/ca\.crt:\/certs\/ca\.crt:ro/);
  assert.match(args, /-v \/abs\/init\.sql:\/init\.sql/);
  assert.match(args, /--network-alias database/);
  assert.ok(args.includes(`--label ${OWNER_LABEL}=shared`));
  assert.ok(args.includes(`--label ${SPEC_LABEL}=${plan.spec}`));
  assert.deepEqual(plan.args.slice(-3), ['sh', '-c', 'postgres -c fsync=off']);
});

await test('container fingerprints change with the definition and with mounted content', () => {
  const service: ComposeService = { image: 'redis:7', command: ['redis-server'] };
  const base = containerPlan(spec(service));
  const changed = containerPlan(spec({ ...service, command: ['redis-server', '--save', ''] }));
  const mounted = containerPlan({ ...spec(service), extraSpec: 'config-v2' });
  assert.ok(base.kind === 'ok' && changed.kind === 'ok' && mounted.kind === 'ok');
  assert.notEqual(base.spec, changed.spec);
  assert.notEqual(base.spec, mounted.spec);
  assert.deepEqual(containerPlan(spec(service)), base, 'the same definition always yields the same plan');
});

await test('container plans refuse definitions that would leak between instances or worktrees', () => {
  assert.deepEqual(containerPlan(spec({ command: ['x'] })), {
    kind: 'error',
    message: 'syn-shared-database: upstream service has no image',
  });
  const worktreeMount = containerPlan(spec({ image: 'x', volumes: ['./backend/data:/data'] }));
  assert.equal(worktreeMount.kind, 'error');
  const namedPerInstance = containerPlan(spec({ image: 'x', volumes: ['cache:/cache'] }, 'instance-abc'));
  assert.ok(namedPerInstance.kind === 'error');
  assert.match(namedPerInstance.message, /would be shared between instances/);
});

await test('build plans and host commands come from the upstream service', () => {
  assert.equal(buildPlan({ image: 'x' }, '/w'), null);
  assert.deepEqual(buildPlan({ build: { context: './backend' } }, '/w'), {
    context: '/w/backend',
    file: '/w/backend/Containerfile',
  });
  assert.deepEqual(buildPlan({ build: { context: 'mcp', dockerfile: 'Dockerfile' } }, '/w'), {
    context: '/w/mcp',
    file: '/w/mcp/Dockerfile',
  });
  assert.equal(hostCommand({}), null);
  assert.deepEqual(hostCommand({ command: ['python', '-m', 'app.worker'] }), [
    'uv',
    'run',
    '--no-sync',
    'python',
    '-m',
    'app.worker',
  ]);
  assert.deepEqual(hostCommand({ command: 'make run' }), ['sh', '-c', 'make run']);
});

await test('host process environment rewrites addresses, names and secret paths only', () => {
  const id = instanceId('/w');
  const environment = processEnvironment({
    worktree: '/w',
    role: 'api',
    ports: slotPorts(2),
    names: instanceNames(id, 1),
    secrets: { worktreeSecrets: '/w/backend/.secrets', sharedCerts: '/state/certs' },
    auditDirectory: '/state/audit',
    mcp: false,
    service: {
      environment: {
        APP_DB_HOST: 'database',
        APP_DB_NAME: 'syntara',
        APP_JWT_KEY_PATH: '/run/secrets/jwt.key',
        APP_TLS_CERT: '/run/secrets/certs/api.crt',
        APP_CALLBACK_URL: 'https://syntara:8000/callback',
        APP_OPTIONAL: '${UNSET_INTEGRATION}',
        APP_INTEGRATION_URL_ALLOWED_HOSTS: '["mcp-server"]',
        NOT_APP: 'ignored',
      },
      volumes: [
        './backend/.secrets/jwt.key:/run/secrets/jwt.key:ro',
        './backend/.secrets/certs/api.crt:/run/secrets/certs/api.crt:ro',
      ],
    },
  });
  const ports = slotPorts(2);
  assert.equal(environment['APP_DB_HOST'], '127.0.0.1');
  assert.equal(environment['APP_DB_NAME'], instanceNames(id, 1).database);
  assert.equal(environment['APP_JWT_KEY_PATH'], '/w/backend/.secrets/jwt.key');
  assert.equal(environment['APP_TLS_CERT'], '/state/certs/api.crt');
  assert.equal(environment['APP_CALLBACK_URL'], `https://localhost:${String(ports.api)}/callback`);
  assert.equal(environment['APP_INTEGRATION_URL_ALLOWED_HOSTS'], '["localhost","127.0.0.1"]');
  assert.equal(
    environment['APP_CORS_ALLOW_ORIGINS'],
    JSON.stringify([`http://localhost:${String(ports.ui)}`, `http://127.0.0.1:${String(ports.ui)}`]),
  );
  assert.equal('APP_OPTIONAL' in environment, false, 'unset upstream integrations keep application defaults');
  assert.equal('NOT_APP' in environment, false);
});

await test('poller identities yield worker PIDs', () => {
  assert.deepEqual(pollerPids('identity 4123@macbook.local\nidentity 77@host-2'), new Set([4123, 77]));
  assert.deepEqual(pollerPids('no pollers'), new Set());
});

await test('lock ports keep the shared lock distinct and instance locks in range', () => {
  assert.equal(lockPort({ kind: 'shared' }), LOCK_PORT_BASE);
  for (const id of ['0000000000', 'ffffffffff', instanceId('/w')]) {
    const port = lockPort({ kind: 'instance', id });
    assert.ok(port > LOCK_PORT_BASE && port < LOCK_PORT_BASE + LOCK_PORT_COUNT);
    assert.equal(lockPort({ kind: 'instance', id }), port);
  }
});
