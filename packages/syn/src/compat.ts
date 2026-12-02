import { join } from 'node:path';
import { readStaticFacts, runProbe } from './compat-adapters.js';
export { DEFAULT_PROBE_TIMEOUT_MS, DEFAULT_PYTHON_COMMAND } from './compat-adapters.js';
import type { ProbeOptions } from './compat-adapters.js';
import type { CompatResult, Expectations } from './compat-contracts.js';
import { composeCommandModules, decideCompatibility } from './compat-decide.js';

export type CheckOptions = {
  readonly pythonCommand: readonly string[];
  readonly timeoutMs: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
};

/** Gather checkout facts and decide. Never reports compatibility without both static and probe evidence. */
export async function checkCompatibility(
  repo: string,
  expectations: Expectations,
  options: CheckOptions,
): Promise<CompatResult> {
  const staticFacts = await readStaticFacts(repo, expectations.makeTargets);
  if (!staticFacts.ok) return { outcome: 'unknown', reason: staticFacts.reason, detail: staticFacts.detail };

  const configuredModules = expectations.moduleServices.flatMap((serviceName) => {
    const service = staticFacts.value.compose.services[serviceName];
    return service === undefined
      ? []
      : composeCommandModules(service.command).map((name) => ({ name, composeService: serviceName }));
  });
  const expectedModules = [
    ...expectations.modules,
    ...configuredModules.filter((candidate) => !expectations.modules.some((entry) => entry.name === candidate.name)),
  ];

  const probeOptions: ProbeOptions = {
    cwd: join(repo, 'backend'),
    pythonCommand: options.pythonCommand,
    timeoutMs: options.timeoutMs,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  const probe = await runProbe(
    { modules: expectedModules.map((entry) => entry.name), settingsClass: expectations.settingsClass },
    probeOptions,
  );
  if (!probe.ok) return { outcome: 'unknown', reason: probe.reason, detail: probe.detail };
  if (probe.value.status === 'error')
    return {
      outcome: 'unknown',
      reason: 'probe-reported-error',
      detail: `${probe.value.stage}: ${probe.value.message}`,
    };

  return decideCompatibility({ ...expectations, modules: expectedModules }, staticFacts.value, probe.value);
}
