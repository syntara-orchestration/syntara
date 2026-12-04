import { z } from 'zod'

/** User-facing CLI name. */
export const TOOL_NAME = 'syn'

export const SHARED_NETWORK = 'syn-shared'
export const SHARED_PREFIX = 'syn-shared-'
export const OWNER_LABEL = 'syn.owner'
export const SPEC_LABEL = 'syn.spec'

/** Upstream Compose services run once and shared by every instance. Each instance gets its own database, namespace and bucket inside them. */
export const CORE_SHARED_SERVICES = ['database', 'temporal', 'temporal-ui', 'moto'] as const
export const MCP_SHARED_SERVICES = ['mcp-server', 'mcp-server-scenarios'] as const

/** Upstream Compose services whose commands run on the host, per instance. */
export const HOST_SERVICES = {
  api: 'syntara',
  worker: 'temporal-worker',
  'background-worker': 'temporal-background-worker',
} as const
export type HostRole = keyof typeof HOST_SERVICES

/** Fixed host ports for the shared infrastructure, separate from instance ports. */
export const SHARED_PORTS = {
  database: 41432,
  temporal: 41233,
  temporalUi: 41081,
  moto: 41555,
  mcp: 41765,
  mcpAuth: 41766,
  mcpForbidden: 41767,
} as const

export const INSTANCE_PORT_BASE = 42000
/** Locks are listening sockets: 43000 gates lifecycle and shared-resource work; 43001–43999 are per-instance locks. */
export const LOCK_PORT_BASE = 43000
export const LOCK_PORT_COUNT = 1000
export const INSTANCE_PORT_STRIDE = 10
/** Slot ports (42000 + slot * stride) must stay below the lock ports at 43000. */
export const MAX_SLOTS = 100

export const ModeSchema = z.enum(['full', 'mock'])
export type Mode = z.infer<typeof ModeSchema>

export const ProcessNameSchema = z.enum(['api', 'worker', 'background-worker', 'ui', 'mock', 'storybook'])
export type ProcessName = z.infer<typeof ProcessNameSchema>

const port = z.number().int().min(1024).max(65535)

const PortsSchema = z.strictObject({ api: port, ui: port, redis: port, mock: port, storybook: port })
export type InstancePorts = z.infer<typeof PortsSchema>

/** A process Syn launched. `startedAt` is the kernel's start time, so a reused PID is never mistaken for ours. */
const ProcessRecordSchema = z.strictObject({
  pid: z.number().int().positive(),
  startedAt: z.string().min(1),
  log: z.string().min(1),
})
export type ProcessRecord = z.infer<typeof ProcessRecordSchema>

const OptionsSchema = z.strictObject({ storybook: z.boolean(), mcp: z.boolean() })
export type StartOptions = z.infer<typeof OptionsSchema>

export const NamesSchema = z.strictObject({
  database: z.string().regex(/^syn_[0-9a-f]{10}_g\d+$/),
  namespace: z.string().regex(/^syn-[0-9a-f]{10}-g\d+$/),
  bucket: z.string().regex(/^syn-[0-9a-f]{10}-g\d+$/),
  redis: z.string().regex(/^syn-[0-9a-f]{10}-redis$/),
})
export type InstanceNames = z.infer<typeof NamesSchema>

export const InstanceRecordSchema = z
  .strictObject({
    schemaVersion: z.literal(2),
    id: z.string().regex(/^[0-9a-f]{10}$/),
    branch: z.string().nullable(),
    worktree: z.string().min(1),
    mode: ModeSchema,
    options: OptionsSchema,
    slot: z
      .number()
      .int()
      .min(0)
      .max(MAX_SLOTS - 1),
    generation: z.number().int().min(0),
    ports: PortsSchema,
    names: NamesSchema,
    connection: z.string().nullable(),
    /** Retained when an instance changes to mock mode so teardown can reach old full-mode resources. */
    redisConnection: z.string().min(1).nullable().optional(),
    /** Full-mode databases remain owned across a switch to mock mode and may live on older machines. */
    databaseResources: z.array(z.strictObject({ connection: z.string().min(1), name: z.string().min(1) })).optional(),
    state: z.enum(['starting', 'running', 'stopped', 'failed']),
    processes: z.partialRecord(ProcessNameSchema, ProcessRecordSchema),
    updatedAt: z.iso.datetime(),
    lastError: z.string().nullable(),
  })
  .refine((record) => (record.mode === 'mock' ? record.connection === null : record.connection !== null), {
    message: 'mock instances must not have a Podman connection and full instances must have one',
    path: ['connection'],
  })
export type InstanceRecord = z.infer<typeof InstanceRecordSchema>

const OperationSchema = z.enum(['start', 'stop', 'restart', 'destroy', 'prune', 'nuke'])
export type Operation = z.infer<typeof OperationSchema>

const FailureCategorySchema = z.enum(['tool', 'upstream', 'environment'])
export type FailureCategory = z.infer<typeof FailureCategorySchema>

/** One lifecycle outcome. The journal is append-only diagnostic history. */
export const JournalEventSchema = z.strictObject({
  at: z.iso.datetime(),
  operation: OperationSchema,
  instance: z.string().nullable(),
  outcome: z.enum(['ok', 'failed', 'cancelled']),
  category: FailureCategorySchema.nullable(),
  durationMs: z.number().int().min(0),
  detail: z.string().max(4000).nullable(),
})
export type JournalEvent = z.infer<typeof JournalEventSchema>

export const GenerationSchema = z.strictObject({ generation: z.number().int().min(0) })

export const MachineListSchema = z.array(
  z.object({ Name: z.string(), Default: z.boolean(), Running: z.boolean() }).loose()
)
export type MachineInfo = z.infer<typeof MachineListSchema>[number]

export const ContainerInspectSchema = z.array(
  z
    .object({
      Id: z.string().optional(),
      State: z.object({ Running: z.boolean() }).loose(),
      Config: z.object({ Labels: z.record(z.string(), z.string()).nullable().optional() }).loose(),
    })
    .loose()
)

/** A failure with its attributed cause. */
export class SynError extends Error {
  constructor(
    readonly category: FailureCategory,
    message: string
  ) {
    super(message)
    this.name = 'SynError'
  }
}

/** The request cannot be satisfied as given (unknown instance, ambiguous selector). Not a lifecycle failure. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UsageError'
  }
}

export class CancelledError extends Error {
  constructor() {
    super('cancelled')
    this.name = 'CancelledError'
  }
}

export type SecretPaths = { readonly worktreeSecrets: string; readonly sharedCerts: string }
