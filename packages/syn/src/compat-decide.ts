import { JwtKeysSchema, StringArraySchema } from './compat-contracts.js';
import type { CompatResult, ComposeFile, Expectations, Finding, ProbeFacts, StaticFacts } from './compat-contracts.js';

type ProbeOk = Extract<ProbeFacts, { status: 'ok' }>;
type ComposeService = ComposeFile['services'][string];

/** Python modules a Compose `command` launches with `-m`, in order. */
export function composeCommandModules(command: ComposeService['command']): string[] {
  if (command === undefined) return [];
  const modules: string[] = [];
  if (Array.isArray(command)) {
    command.forEach((token, index) => {
      const next = command[index + 1];
      if (token === '-m' && next !== undefined) modules.push(next);
      // Shell-wrapped commands (`sh -c '…'`) carry the module inside one string.
      if (token.includes(' -m ')) modules.push(...shellModules(token));
    });
    return modules;
  }
  return shellModules(command);
}

function shellModules(text: string): string[] {
  return [...text.matchAll(/\bpython3?\s+-m\s+([A-Za-z_][\w.]*)/g)].flatMap((match) =>
    match[1] === undefined ? [] : [match[1]],
  );
}

/** Compose environment as KEY -> raw value (null when only the key is listed). */
export function composeEnvironment(service: ComposeService): Map<string, string | null> {
  const environment = new Map<string, string | null>();
  const declared = service.environment;
  if (declared === undefined) return environment;
  if (Array.isArray(declared)) {
    for (const entry of declared) {
      const separator = entry.indexOf('=');
      if (separator === -1) environment.set(entry, null);
      else environment.set(entry.slice(0, separator), entry.slice(separator + 1));
    }
    return environment;
  }
  for (const [key, value] of Object.entries(declared)) environment.set(key, value === null ? null : String(value));
  return environment;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function parseStringArray(raw: string): string[] | null {
  const parsed = StringArraySchema.safeParse(parseJson(raw));
  return parsed.success ? parsed.data : null;
}

function parseKeyIds(raw: string): string[] | null {
  const parsed = JwtKeysSchema.safeParse(parseJson(raw));
  return parsed.success ? parsed.data.map((entry) => entry.key_id) : null;
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  const a = new Set(left);
  const b = new Set(right);
  return a.size === b.size && [...a].every((item) => b.has(item));
}

/** Compare a launcher's expectations with facts from one checkout. Pure. */
export function decideCompatibility(
  expectations: Expectations,
  staticFacts: StaticFacts,
  probe: ProbeOk,
): CompatResult {
  const findings: Finding[] = [];
  const services = staticFacts.compose.services;
  const foundModules = new Map(probe.modules.map((entry) => [entry.name, entry.found]));
  const settings = new Set(probe.settingsVariables);

  for (const service of expectations.composeServices) {
    if (!(service in services)) findings.push({ kind: 'service-missing', severity: 'breaking', service });
  }

  for (const serviceName of expectations.moduleServices) {
    const service = services[serviceName];
    if (service !== undefined && composeCommandModules(service.command).length === 0)
      findings.push({ kind: 'host-command-missing', severity: 'breaking', service: serviceName });
  }

  for (const expected of expectations.modules) {
    if (foundModules.get(expected.name) !== true) {
      findings.push({ kind: 'module-missing', severity: 'breaking', module: expected.name });
      continue;
    }
    if (expected.composeService === null) continue;
    const service = services[expected.composeService];
    if (service === undefined) continue; // reported as service-missing when expected
    const upstreamModules = composeCommandModules(service.command);
    if (upstreamModules.length > 0 && !upstreamModules.includes(expected.name)) {
      findings.push({
        kind: 'module-superseded',
        severity: 'warning',
        module: expected.name,
        composeService: expected.composeService,
        upstreamModules,
      });
    }
  }

  for (const { directory, target } of expectations.makeTargets) {
    if (staticFacts.makeTargets.get(directory)?.has(target) !== true) {
      findings.push({ kind: 'make-target-missing', severity: 'breaking', directory, target });
    }
  }

  for (const variable of expectations.settingsVariables) {
    if (!settings.has(variable)) findings.push({ kind: 'settings-variable-unknown', severity: 'warning', variable });
  }

  for (const variable of expectations.composeVariables) {
    if (!staticFacts.composeInterpolationVariables.has(variable))
      findings.push({ kind: 'compose-variable-unused', severity: 'warning', variable });
  }

  for (const value of expectations.values) {
    const service = services[value.composeService];
    const raw = service === undefined ? undefined : composeEnvironment(service).get(value.variable);
    const upstream =
      raw === undefined || raw === null
        ? null
        : value.mode === 'jwt-key-ids'
          ? parseKeyIds(raw)
          : parseStringArray(raw);
    if (upstream === null || !sameSet(upstream, value.expected)) {
      findings.push({
        kind: 'value-mismatch',
        severity: value.severity,
        variable: value.variable,
        composeService: value.composeService,
        expected: value.expected,
        upstream,
      });
    }
  }

  const launcherSets = new Set([
    ...expectations.settingsVariables,
    ...expectations.composeVariables,
    ...expectations.nonSettingsVariables,
    ...expectations.upstreamEnvironment.intentionallyUnset,
  ]);
  const unset = new Map<string, string[]>();
  for (const serviceName of expectations.upstreamEnvironment.forwardAll
    ? []
    : expectations.upstreamEnvironment.services) {
    const service = services[serviceName];
    if (service === undefined) continue;
    for (const key of composeEnvironment(service).keys()) {
      if (!key.startsWith('APP_') || launcherSets.has(key)) continue;
      unset.set(key, [...(unset.get(key) ?? []), serviceName]);
    }
  }
  for (const [variable, composeServices] of [...unset].sort(([a], [b]) => a.localeCompare(b))) {
    findings.push({ kind: 'upstream-variable-unset', severity: 'warning', variable, composeServices });
  }

  if (findings.length === 0) return { outcome: 'compatible', findings: [] };
  return {
    outcome: findings.some((finding) => finding.severity === 'breaking') ? 'incompatible' : 'warning',
    findings,
  };
}

export function describeFinding(finding: Finding): string {
  switch (finding.kind) {
    case 'module-missing':
      return `module ${finding.module} cannot be imported`;
    case 'module-superseded':
      return `launches ${finding.module}, but upstream service ${finding.composeService} runs ${finding.upstreamModules.join(', ')}`;
    case 'service-missing':
      return `Compose service ${finding.service} is missing`;
    case 'host-command-missing':
      return `Compose service ${finding.service} has no Python module command`;
    case 'make-target-missing':
      return `make target ${finding.directory}/${finding.target} is missing`;
    case 'settings-variable-unknown':
      return `sets ${finding.variable}, which the application settings do not read`;
    case 'compose-variable-unused':
      return `sets ${finding.variable}, which the Compose file does not reference`;
    case 'value-mismatch':
      return `${finding.variable} expected ${JSON.stringify(finding.expected)}, upstream ${finding.composeService} has ${finding.upstream === null ? 'an unreadable or missing value' : JSON.stringify(finding.upstream)}`;
    case 'upstream-variable-unset':
      return `upstream sets ${finding.variable} for ${finding.composeServices.join(', ')}; the launcher neither sets nor intentionally omits it`;
  }
}
