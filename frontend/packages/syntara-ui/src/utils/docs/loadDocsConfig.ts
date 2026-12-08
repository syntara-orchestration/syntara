// Documentation URLs and paths plus the community homepage. Optional *.overlay.json files
// may set the product base URL or override individual destinations.

import { z } from 'zod'

import baseDocsConfig from './docsConfig.json' with { type: 'json' }
import baseDocsUrls from './docsUrls.json' with { type: 'json' }

const overlayConfigModules = import.meta.glob('./docsConfig.overlay.json', {
  eager: true,
  import: 'default',
})
const overlayUrlsModules = import.meta.glob('./docsUrls.overlay.json', {
  eager: true,
  import: 'default',
})

/** Overlay may set product base / version only — never communityBaseUrl. */
const docsConfigOverlaySchema = z
  .object({
    productBaseUrl: z.string().min(1).optional(),
    version: z.string().min(1).optional(),
  })
  .strict()

const docsUrlsOverlaySchema = z.record(z.string(), z.string())

export type DocsConfig = {
  communityBaseUrl: string
  communityPaths?: Readonly<Record<string, string>>
  productBaseUrl?: string
  version: string
}

type DocsConfigOverlay = z.infer<typeof docsConfigOverlaySchema>

/** Parse overlay config; throws if shape is invalid (fails the build/module load). */
export function parseDocsConfigOverlay(raw: unknown): DocsConfigOverlay | undefined {
  if (raw === undefined) {
    return undefined
  }
  return docsConfigOverlaySchema.parse(raw)
}

/** Parse overlay URL map; throws if shape is invalid. */
export function parseDocsUrlsOverlay(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined) {
    return undefined
  }
  return docsUrlsOverlaySchema.parse(raw)
}

/**
 * Merge base + overlay. Overlay can add productBaseUrl and override version,
 * but cannot clobber communityBaseUrl.
 */
export function mergeDocsConfig(base: DocsConfig, overlay: DocsConfigOverlay | undefined): DocsConfig {
  return {
    communityBaseUrl: base.communityBaseUrl,
    ...(base.communityPaths ? { communityPaths: base.communityPaths } : {}),
    version: overlay?.version ?? base.version,
    ...(overlay?.productBaseUrl ? { productBaseUrl: overlay.productBaseUrl } : {}),
  }
}

/** Overlay paths win per key; missing keys keep the base paths (merge, not full replace). */
export function mergeDocsUrls(
  base: Record<string, string>,
  overlay: Record<string, string> | undefined
): Record<string, string> {
  return {
    ...base,
    ...overlay,
  }
}

const overlayConfig = parseDocsConfigOverlay(overlayConfigModules['./docsConfig.overlay.json'])
const overlayUrls = parseDocsUrlsOverlay(overlayUrlsModules['./docsUrls.overlay.json'])

export const docsConfig: DocsConfig = mergeDocsConfig(baseDocsConfig, overlayConfig)

export const docsUrls: Record<string, string> = mergeDocsUrls(baseDocsUrls, overlayUrls)
