import { z } from 'zod';

/** User-facing CLI name; persisted paths and Podman identifiers use the same name. */
export const TOOL_NAME = 'syn';

const variableName = z.string().regex(/^[A-Z][A-Z0-9_]*$/);
const moduleName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/);
const severity = z.enum(['breaking', 'warning']);

/** What a launcher relies on in a syntara checkout. Maintained as data and checked against the launcher's source by tests. */
export const ExpectationsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  tool: z.string().min(1),
  settingsClass: z.string().regex(/^[A-Za-z_][\w.]*:[A-Za-z_]\w*$/),
  /** APP_* variables the launcher sets that the application's Settings must read. */
  settingsVariables: z.array(variableName),
  /** Variables the launcher passes only for Compose interpolation. */
  composeVariables: z.array(variableName),
  /** Variables the launcher sets outside the application's Settings model. */
  nonSettingsVariables: z.array(variableName).default([]),
  composeServices: z.array(z.string().min(1)),
  modules: z.array(
    z.strictObject({
      name: moduleName,
      /** Upstream Compose service whose command defines the canonical module, if any. */
      composeService: z.string().min(1).nullable(),
    }),
  ),
  /** Compose services whose configured Python command supplies modules syn launches. */
  moduleServices: z.array(z.string().min(1)).default([]),
  makeTargets: z.array(z.strictObject({ directory: z.string().min(1), target: z.string().min(1) })),
  values: z.array(
    z.strictObject({
      variable: variableName,
      composeService: z.string().min(1),
      mode: z.enum(['json-array-set', 'jwt-key-ids']),
      expected: z.array(z.string()),
      severity,
    }),
  ),
  /** Compose environment keys of these services that the launcher must either set or list as intentionally unset. */
  upstreamEnvironment: z.strictObject({
    services: z.array(z.string().min(1)),
    intentionallyUnset: z.array(variableName),
    /** syn forwards every APP_* value supplied by an upstream host service. */
    forwardAll: z.boolean().default(false),
  }),
});
export type Expectations = z.infer<typeof ExpectationsSchema>;

/** JSON printed by compat-probe.py. External data: validated before use. */
export const ProbeFactsSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    schemaVersion: z.literal(1),
    modules: z.array(z.strictObject({ name: moduleName, found: z.boolean() })),
    settingsVariables: z.array(variableName),
  }),
  z.strictObject({
    status: z.literal('error'),
    schemaVersion: z.literal(1),
    stage: z.enum(['arguments', 'settings-import', 'settings-shape']),
    message: z.string().max(2000),
  }),
]);
export type ProbeFacts = z.infer<typeof ProbeFactsSchema>;

const composeEnvironment = z.union([
  z.array(z.string()),
  z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
]);

export const ComposeFileSchema = z
  .object({
    services: z.record(
      z.string(),
      z
        .object({
          command: z.union([z.string(), z.array(z.string())]).optional(),
          environment: composeEnvironment.optional(),
        })
        .loose(),
    ),
  })
  .loose();
export type ComposeFile = z.infer<typeof ComposeFileSchema>;

/** Shapes of JSON-valued environment variables compared by `values`. */
export const StringArraySchema = z.array(z.string());
export const JwtKeysSchema = z.array(z.object({ key_id: z.string() }).loose());

/** Checkout facts gathered without running application code (make is asked with a dry run). */
export type StaticFacts = {
  readonly compose: ComposeFile;
  readonly composeInterpolationVariables: ReadonlySet<string>;
  readonly makeTargets: ReadonlyMap<string, ReadonlySet<string>>;
};

export type Finding =
  | { readonly kind: 'module-missing'; readonly severity: 'breaking'; readonly module: string }
  | {
      readonly kind: 'module-superseded';
      readonly severity: 'warning';
      readonly module: string;
      readonly composeService: string;
      readonly upstreamModules: readonly string[];
    }
  | { readonly kind: 'service-missing'; readonly severity: 'breaking'; readonly service: string }
  | { readonly kind: 'host-command-missing'; readonly severity: 'breaking'; readonly service: string }
  | {
      readonly kind: 'make-target-missing';
      readonly severity: 'breaking';
      readonly directory: string;
      readonly target: string;
    }
  | { readonly kind: 'settings-variable-unknown'; readonly severity: 'warning'; readonly variable: string }
  | { readonly kind: 'compose-variable-unused'; readonly severity: 'warning'; readonly variable: string }
  | {
      readonly kind: 'value-mismatch';
      readonly severity: 'breaking' | 'warning';
      readonly variable: string;
      readonly composeService: string;
      readonly expected: readonly string[];
      readonly upstream: readonly string[] | null;
    }
  | {
      readonly kind: 'upstream-variable-unset';
      readonly severity: 'warning';
      readonly variable: string;
      readonly composeServices: readonly string[];
    };

export type CompatResult =
  | { readonly outcome: 'compatible'; readonly findings: readonly [] }
  | { readonly outcome: 'warning'; readonly findings: readonly Finding[] }
  | { readonly outcome: 'incompatible'; readonly findings: readonly Finding[] }
  | { readonly outcome: 'unknown'; readonly reason: UnknownReason; readonly detail: string };

export type UnknownReason =
  | 'compose-unreadable'
  | 'compose-invalid'
  | 'makefile-unreadable'
  | 'probe-failed'
  | 'probe-timeout'
  | 'probe-cancelled'
  | 'probe-output-invalid'
  | 'probe-reported-error';

export const EXIT_CODES = { compatible: 0, warning: 1, incompatible: 2, unknown: 3, usage: 64 } as const;
