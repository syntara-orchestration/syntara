import { createHash } from 'node:crypto';
import type { ComposeFile } from './compat-contracts.js';
import { composeEnvironment } from './compat-decide.js';
import {
  INSTANCE_PORT_BASE,
  LOCK_PORT_BASE,
  LOCK_PORT_COUNT,
  INSTANCE_PORT_STRIDE,
  MAX_SLOTS,
  OWNER_LABEL,
  SHARED_PORTS,
  SPEC_LABEL,
} from './instance-contracts.js';
import type { HostRole, InstanceNames, InstancePorts, SecretPaths } from './instance-contracts.js';

export type ComposeService = ComposeFile['services'][string];

/** Stable identity for a worktree's real path. Branch names are display metadata, never identity. */
export function instanceId(worktreeRealPath: string): string {
  return createHash('sha256').update(worktreeRealPath).digest('hex').slice(0, 10);
}

/** Per-instance resource names. The generation advances on destroy so leftover data is never reattached. */
export function instanceNames(id: string, generation: number): InstanceNames {
  return {
    database: `syn_${id}_g${String(generation)}`,
    namespace: `syn-${id}-g${String(generation)}`,
    bucket: `syn-${id}-g${String(generation)}`,
    redis: `syn-${id}-redis`,
  };
}

export function slotPorts(slot: number): InstancePorts {
  const base = INSTANCE_PORT_BASE + slot * INSTANCE_PORT_STRIDE;
  return { api: base, ui: base + 1, redis: base + 2, mock: base + 3, storybook: base + 4 };
}

export function firstFreeSlot(used: ReadonlySet<number>): number | null {
  for (let slot = 0; slot < MAX_SLOTS; slot += 1) if (!used.has(slot)) return slot;
  return null;
}

/**
 * Resolve $VAR, ${VAR}, ${VAR:-default}, ${VAR-default}, ${VAR:+alt}, ${VAR+alt} and $$ as Compose does.
 * Unset variables without a default become ''. Required forms (${VAR:?err}) are left unchanged.
 */
export function interpolate(value: string, variables: ReadonlyMap<string, string>): string {
  return value.replace(
    /\$\$|\$([A-Za-z_][A-Za-z0-9_]*)|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-+])([^}]*))?\}/g,
    (
      match,
      bare: string | undefined,
      name: string | undefined,
      operator: string | undefined,
      word: string | undefined,
    ) => {
      if (match === '$$') return '$';
      const key = bare ?? name;
      if (key === undefined) return match;
      const set = variables.get(key);
      const present = set !== undefined && (operator === undefined || !operator.startsWith(':') || set !== '');
      if (operator?.endsWith('+') === true) return present ? (word ?? '') : '';
      if (present) return set;
      return word ?? '';
    },
  );
}

/** A service's environment value with Compose defaults applied. */
export function composeValue(
  service: ComposeService,
  key: string,
  variables: ReadonlyMap<string, string> = new Map(),
): string | null {
  const raw = composeEnvironment(service).get(key);
  return raw === undefined || raw === null ? null : interpolate(raw, variables);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export const SHARED_VARIABLES: ReadonlyMap<string, string> = new Map([
  ['APP_DB_PORT', String(SHARED_PORTS.database)],
  ['APP_TEMPORAL_PORT', String(SHARED_PORTS.temporal)],
  ['APP_TEMPORAL_UI_PORT', String(SHARED_PORTS.temporalUi)],
  ['APP_MOTO_PORT', String(SHARED_PORTS.moto)],
  ['MCP_PORT', String(SHARED_PORTS.mcp)],
  ['MCP_AUTH_PORT', String(SHARED_PORTS.mcpAuth)],
  ['MCP_FORBIDDEN_PORT', String(SHARED_PORTS.mcpForbidden)],
]);

export type ContainerSpec = {
  readonly name: string;
  readonly service: ComposeService;
  readonly network: string;
  readonly alias: string | null;
  readonly variables: ReadonlyMap<string, string>;
  readonly sharedDirectory: string;
  readonly owner: string;
  /** Content the container reads from mounts, folded into the fingerprint so mount changes count as drift. */
  readonly extraSpec?: string;
};

export type ContainerPlan =
  | { readonly kind: 'ok'; readonly image: string; readonly args: readonly string[]; readonly spec: string }
  | { readonly kind: 'error'; readonly message: string };

/**
 * Translate one upstream Compose service into `podman run` arguments, so no Compose
 * provider is needed. Relative mounts are moved to Syn-owned copies so a shared
 * container never depends on a particular worktree. `spec` fingerprints the definition.
 */
export function containerPlan(spec: ContainerSpec): ContainerPlan {
  const service = spec.service;
  const rawImage = service['image'];
  if (typeof rawImage !== 'string') return { kind: 'error', message: `${spec.name}: upstream service has no image` };
  const resolve = (value: string) => interpolate(value, spec.variables);
  const image = resolve(rawImage);
  const body: string[] = [];
  for (const port of stringList(service['ports'])) body.push('-p', resolve(port));
  for (const [key, raw] of composeEnvironment(service)) if (raw !== null) body.push('-e', `${key}=${resolve(raw)}`);
  for (const volume of stringList(service['volumes'])) {
    const [source = '', ...rest] = resolve(volume).split(':');
    let host: string;
    if (source.startsWith('./backend/.secrets/certs/'))
      host = `${spec.sharedDirectory}/certs/${source.slice('./backend/.secrets/certs/'.length)}`;
    else if (source.startsWith('./backend/containers/temporal-server/'))
      host = `${spec.sharedDirectory}/temporal-server/${source.slice('./backend/containers/temporal-server/'.length)}`;
    else if (source.startsWith('./'))
      return { kind: 'error', message: `${spec.name}: unsupported worktree mount ${source}` };
    else if (source.startsWith('/')) host = source;
    else if (spec.owner === 'shared') host = `syn-shared-${source}`;
    else
      return {
        kind: 'error',
        message: `${spec.name}: per-instance named volume ${source} is not supported (it would be shared between instances)`,
      };
    body.push('-v', [host, ...rest].join(':'));
  }
  const health: unknown = service['healthcheck'];
  if (typeof health === 'object' && health !== null && 'test' in health) {
    const test = typeof health.test === 'string' ? ['CMD-SHELL', health.test] : stringList(health.test);
    const resolved = test.map(resolve);
    if (resolved[0] === 'CMD-SHELL' && resolved[1] !== undefined) body.push('--health-cmd', resolved[1]);
    else if (resolved[0] === 'CMD') body.push('--health-cmd', JSON.stringify(resolved.slice(1)));
  }
  body.push(image);
  const command = service.command;
  if (typeof command === 'string') {
    const resolved = resolve(command);
    const unwrapped = /^sh -c "(.*)"$/s.exec(resolved);
    body.push('sh', '-c', unwrapped?.[1] ?? resolved);
  } else if (command !== undefined) {
    body.push(...command.map(resolve));
  }
  const fingerprint = createHash('sha256')
    .update(JSON.stringify(body) + (spec.extraSpec ?? ''))
    .digest('hex')
    .slice(0, 16);
  const head = [
    'run',
    '-d',
    '--name',
    spec.name,
    '--network',
    spec.network,
    '--label',
    `${OWNER_LABEL}=${spec.owner}`,
    '--label',
    `${SPEC_LABEL}=${fingerprint}`,
  ];
  if (spec.alias !== null) head.push('--network-alias', spec.alias);
  return { kind: 'ok', image, args: [...head, ...body], spec: fingerprint };
}

export type BuildPlan = { readonly context: string; readonly file: string } | null;

export function buildPlan(service: ComposeService, worktree: string): BuildPlan {
  const build: unknown = service['build'];
  if (typeof build !== 'object' || build === null || !('context' in build) || typeof build.context !== 'string')
    return null;
  const context = `${worktree}/${build.context.replace(/^\.\//, '')}`;
  const file =
    'dockerfile' in build && typeof build.dockerfile === 'string'
      ? `${context}/${build.dockerfile}`
      : `${context}/Containerfile`;
  return { context, file };
}

/** Host command for an upstream service: Compose's own command, run through the checkout's uv environment. */
export function hostCommand(service: ComposeService): string[] | null {
  const command = service.command;
  if (command === undefined) return null;
  const argv = typeof command === 'string' ? ['sh', '-c', command] : [...command];
  if (argv[0] === 'python' || argv[0] === 'python3') return ['uv', 'run', '--no-sync', ...argv];
  return argv;
}

/** Map container secret paths to host paths using the service's own bind mounts. TLS material comes from the shared directory. */
function secretPathMap(service: ComposeService, worktree: string, secrets: SecretPaths): Map<string, string> {
  const map = new Map<string, string>();
  for (const volume of stringList(service['volumes'])) {
    const [source, target] = volume.split(':');
    if (source === undefined || target === undefined || !source.startsWith('./backend/.secrets/')) continue;
    const relative = source.slice('./backend/.secrets/'.length);
    map.set(
      target,
      relative.startsWith('certs/')
        ? `${secrets.sharedCerts}/${relative.slice('certs/'.length)}`
        : `${worktree}/backend/.secrets/${relative}`,
    );
  }
  return map;
}

export type EnvironmentInputs = {
  readonly worktree: string;
  readonly service: ComposeService;
  readonly role: HostRole;
  readonly ports: InstancePorts;
  readonly names: InstanceNames;
  readonly secrets: SecretPaths;
  readonly auditDirectory: string;
  readonly mcp: boolean;
};

/**
 * Environment for one host process, derived from upstream's Compose service so new
 * upstream variables arrive automatically. Only addresses, names and paths are rewritten.
 */
export function processEnvironment(inputs: EnvironmentInputs): Record<string, string> {
  const api = `https://localhost:${String(inputs.ports.api)}`;
  const overrides = new Map<string, string>([
    ['APP_DB_HOST', '127.0.0.1'],
    ['APP_DB_PORT', String(SHARED_PORTS.database)],
    ['APP_DB_NAME', inputs.names.database],
    ['APP_CACHE_HOST', '127.0.0.1'],
    ['APP_CACHE_PORT', String(inputs.ports.redis)],
    ['APP_TEMPORAL_ADDRESS', `localhost:${String(SHARED_PORTS.temporal)}`],
    ['APP_TEMPORAL_NAMESPACE', inputs.names.namespace],
    ['APP_S3_ENDPOINT_URL', `http://127.0.0.1:${String(SHARED_PORTS.moto)}`],
    ['APP_S3_BUCKET_NAME', inputs.names.bucket],
    ['APP_SERVER_HOST', '127.0.0.1'],
    ['APP_SERVER_PORT', String(inputs.ports.api)],
    ['APP_SERVER_PUBLIC_URL', api],
    ['APP_AUDIT_EXPORT_DIR', inputs.auditDirectory],
    ['APP_ADMIN_PASSWORD_PATH', `${inputs.worktree}/backend/.secrets/admin-password`],
  ]);
  if (inputs.role === 'api')
    overrides.set(
      'APP_CORS_ALLOW_ORIGINS',
      JSON.stringify([`http://localhost:${String(inputs.ports.ui)}`, `http://127.0.0.1:${String(inputs.ports.ui)}`]),
    );
  const secretPaths = secretPathMap(inputs.service, inputs.worktree, inputs.secrets);
  const hostRewrites: [string, string][] = [
    ['https://syntara:8000', api],
    ['http://syntara:8000', api],
    ['http://mcp-server:8765', `http://localhost:${String(SHARED_PORTS.mcp)}`],
  ];
  const environment: Record<string, string> = {};
  for (const [key, raw] of composeEnvironment(inputs.service)) {
    if (!key.startsWith('APP_') || raw === null) continue;
    let value = interpolate(raw, new Map());
    if (value === '') continue; // Unset upstream integrations stay at application defaults.
    for (const [container, host] of secretPaths) value = value.replaceAll(container, host);
    for (const [from, to] of hostRewrites) value = value.replaceAll(from, to);
    if (key === 'APP_INTEGRATION_URL_ALLOWED_HOSTS')
      value = JSON.stringify(['localhost', '127.0.0.1', ...(inputs.mcp ? ['mcp-server'] : [])]);
    environment[key] = value;
  }
  for (const [key, value] of overrides) environment[key] = value;
  return environment;
}

/** Process IDs from Temporal poller identities (`pid@host`). */
export function pollerPids(taskQueueDescription: string): Set<number> {
  return new Set([...taskQueueDescription.matchAll(/\b(\d+)@[\w.-]+/g)].map((match) => Number(match[1])));
}

export type LockName = { readonly kind: 'shared' } | { readonly kind: 'instance'; readonly id: string };

/** The port that holds a lock. Two instances may share a port; that only serializes them, never breaks exclusion. */
export function lockPort(lock: LockName): number {
  if (lock.kind === 'shared') return LOCK_PORT_BASE;
  const hash = Number.parseInt(createHash('sha256').update(lock.id).digest('hex').slice(0, 8), 16);
  return LOCK_PORT_BASE + 1 + (hash % (LOCK_PORT_COUNT - 1));
}

export function lockLabel(lock: LockName): string {
  return lock.kind === 'shared' ? 'shared' : `instance-${lock.id}`;
}
