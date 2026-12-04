import type { BlockedStepType, NodeKind } from '../../hooks/useStepTypesQuery'

/** Minimal palette entry shape the gate needs — a registry step type or one of its subtypes. */
export type GateablePaletteEntry = {
  id: string
  subtypes?: readonly { id: string }[]
}

/** Gating verdict for one palette entry. */
export type PaletteEntryGate = {
  /** The backend step type this entry creates, or `null` for container entries. */
  kind: string | null
  /** The caller may not author any step type represented by this entry. */
  isBlocked: boolean
  /** Why the step type is blocked, when it is. */
  blockedBy: BlockedStepType | null
  /** Number of individual step types restricted by a permission verdict. */
  restrictedCount: number
}

/**
 * Tooltip shown on a palette entry the caller may not add.
 *
 * The prototype sentence, naming the step type only: policy names and scopes
 * belong in audit events, never in caller-facing copy (AC-3.g, R11).
 */
export function stepTypeBlockedTooltip(blockedBy: BlockedStepType): string {
  return `You don't have permission to write ${blockedBy.label} steps.`
}

/**
 * Message shown when pasting or duplicating a blocked step type on the canvas
 * is refused. Same wording as the palette tooltip for the blocked kind.
 */
export function stepTypeBlockedMessage(blockedBy: BlockedStepType): string {
  return stepTypeBlockedTooltip(blockedBy)
}

/**
 * The same message for several blocked step types at once, so the caller sees
 * every type in one pass: "Script", "Script and Approval", "Script, Approval and Email".
 */
export function stepTypesBlockedMessage(blocked: readonly BlockedStepType[]): string {
  const labels = blocked.map(({ label }) => label)
  const joined = labels.length > 1 ? `${labels.slice(0, -1).join(', ')} and ${labels.at(-1)}` : labels.join('')
  return `You don't have permission to write ${joined} steps.`
}

/** Message shown when a canvas action is refused because the permissions are still loading. */
export const STEP_TYPE_PERMISSIONS_LOADING_MESSAGE = 'Step type permissions are still loading. Try again in a moment.'

/** Tooltip shown on every entry when the permissions endpoint is unavailable. */
export const STEP_TYPE_PERMISSIONS_UNAVAILABLE_TOOLTIP =
  'Step type permissions could not be loaded. Ask an administrator to check the server.'

const RESTRICTED_CATEGORY_TOOLTIP = 'You don’t have permission to write any step types in this category.'

/**
 * Tooltip shown on every entry when no project is selected.
 *
 * Step-type denies are evaluated per project, so without one the panel cannot
 * know what the caller may add and fails closed rather than allowing everything.
 */
export const STEP_TYPE_NO_PROJECT_TOOLTIP = 'Select a project to check step permissions'

/**
 * Decide, per palette entry, whether it must be shown disabled.
 *
 * A `step_type:write` deny (or a missing allow) blocks the entry: the panel
 * hides it by default and shows it with an explanatory tooltip when revealed.
 *
 * Container entries (`trigger`, `action`, `logic`, `aap-execution`) create no
 * step themselves; they are restricted only when every subtype is blocked.
 *
 * When the permissions are unavailable the gate fails closed: every entry is
 * disabled with a tooltip explaining why, so the panel never claims
 * everything is allowed. The server still rejects the save.
 *
 * @param entry Palette entry, optionally carrying its subtypes.
 * @param nodeKindByKind Registry entries from `GET /step_types`, keyed by kind.
 * @param isUnavailable True when the permissions endpoint failed or returned nothing.
 * @returns The gating verdict for the entry.
 */
export function gatePaletteEntry(
  entry: GateablePaletteEntry,
  nodeKindByKind: ReadonlyMap<string, NodeKind>,
  isUnavailable = false
): PaletteEntryGate {
  if (isUnavailable) {
    return { kind: null, isBlocked: true, blockedBy: null, restrictedCount: 0 }
  }

  if (entry.subtypes?.length) {
    const restrictedCount = entry.subtypes.filter(
      (subtype) => nodeKindByKind.get(subtype.id)?.can_write === false
    ).length
    return {
      kind: null,
      isBlocked: restrictedCount === entry.subtypes.length,
      blockedBy: null,
      restrictedCount,
    }
  }

  // Palette ids are the backend kinds themselves; ids the endpoint did not
  // report (container entries, the generic placeholder) have no verdict.
  const nodeKind = nodeKindByKind.get(entry.id)
  if (!nodeKind) return { kind: null, isBlocked: false, blockedBy: null, restrictedCount: 0 }

  const isBlocked = !nodeKind.can_write
  return { kind: entry.id, isBlocked, blockedBy: nodeKind.blocked_by ?? null, restrictedCount: isBlocked ? 1 : 0 }
}

/** A palette entry plus the presentation flags the list renderer needs. */
export type GatedPaletteEntry<T extends GateablePaletteEntry> = T & {
  restrictedCount: number
  isDisabled?: boolean
  isRestrictedCategory?: boolean
  restrictionTooltip?: string
}

/**
 * Mark blocked step types as disabled and fully restricted categories as openable.
 *
 * Every entry is returned; whether blocked ones are shown is the caller's
 * choice (see {@link filterRestrictedEntries}).
 *
 * @param entries Palette entries in display order.
 * @param nodeKindByKind Registry entries from `GET /step_types`, keyed by kind.
 * @param isUnavailable True when the permissions endpoint failed, returned nothing, or no project is selected.
 * @param unavailableTooltip Tooltip for entries disabled because the permissions are unavailable.
 * @returns The entries in display order with their restriction flags and tooltips.
 */
export function gatePaletteEntries<T extends GateablePaletteEntry>(
  entries: readonly T[],
  nodeKindByKind: ReadonlyMap<string, NodeKind>,
  isUnavailable = false,
  unavailableTooltip: string = STEP_TYPE_PERMISSIONS_UNAVAILABLE_TOOLTIP
): GatedPaletteEntry<T>[] {
  return entries.map((entry) => {
    const gate = gatePaletteEntry(entry, nodeKindByKind, isUnavailable)
    const gatedEntry = { ...entry, restrictedCount: gate.restrictedCount }
    if (!gate.isBlocked) return gatedEntry

    if (!isUnavailable && entry.subtypes?.length) {
      return { ...gatedEntry, isRestrictedCategory: true, restrictionTooltip: RESTRICTED_CATEGORY_TOOLTIP }
    }

    return {
      ...gatedEntry,
      isDisabled: true,
      restrictionTooltip: gate.blockedBy ? stepTypeBlockedTooltip(gate.blockedBy) : unavailableTooltip,
    }
  })
}

/**
 * Hide restricted step types and fully restricted categories unless the author asked to see them.
 *
 * @param entries Gated palette entries in display order.
 * @param showRestricted True to keep restricted entries in the list.
 * @returns The entries to render and how many restricted step types they represent.
 */
export function filterRestrictedEntries<T extends GateablePaletteEntry>(
  entries: readonly GatedPaletteEntry<T>[],
  showRestricted: boolean
): { entries: GatedPaletteEntry<T>[]; restrictedCount: number } {
  const restrictedCount = entries.reduce((count, entry) => count + entry.restrictedCount, 0)
  return {
    entries: showRestricted
      ? [...entries]
      : entries.filter((entry) => !entry.isDisabled && !entry.isRestrictedCategory),
    restrictedCount,
  }
}
