import { renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { DocLinkProvider } from './DocLinkProvider'
import docsUrls from './docsUrls.json' with { type: 'json' }
import { resolveDocUrl, useDocLink } from './useDocLink'

vi.mock('./loadDocsConfig', async (importOriginal) => {
  const base = await import('./docsConfig.json')
  const actual = await importOriginal<typeof import('./loadDocsConfig')>()
  return {
    ...actual,
    docsConfig: {
      communityBaseUrl: base.default.communityBaseUrl,
      version: base.default.version,
    },
  }
})

const COMMUNITY_README = 'https://github.com/syntara-orchestration/syntara/blob/devel/README.md'

const PRODUCT_BASE = 'https://example.invalid/docs/{version}/'

function wrapper({ children }: Readonly<{ children: ReactNode }>) {
  return <DocLinkProvider>{children}</DocLinkProvider>
}

describe('resolveDocUrl', () => {
  it('links available community pages directly without changing other documentation links', () => {
    const config = {
      communityBaseUrl: COMMUNITY_README,
      version: '2.5',
      communityPaths: { builder: 'frontend/docs/architecture.md' },
    }
    expect(resolveDocUrl('builder', { mode: 'community', version: '2.5', config })).toBe(
      'https://github.com/syntara-orchestration/syntara/blob/devel/frontend/docs/architecture.md'
    )
    expect(resolveDocUrl('workflows', { mode: 'community', version: '2.5', config })).toBe(COMMUNITY_README)
  })

  it('returns community homepage in community mode', () => {
    expect(
      resolveDocUrl('workflows', {
        mode: 'community',
        version: '2.5',
        config: { communityBaseUrl: COMMUNITY_README, version: '2.5' },
        urls: docsUrls,
      })
    ).toBe(COMMUNITY_README)
  })

  it('falls back to community homepage in extended mode without productBaseUrl', () => {
    expect(
      resolveDocUrl('workflows', {
        mode: 'extended',
        version: '2.5',
        config: { communityBaseUrl: COMMUNITY_README, version: '2.5' },
        urls: docsUrls,
      })
    ).toBe(COMMUNITY_README)
  })

  it('uses productBaseUrl + path in extended mode when productBaseUrl is set', () => {
    expect(
      resolveDocUrl('workflows', {
        mode: 'extended',
        version: '2.5',
        config: {
          communityBaseUrl: COMMUNITY_README,
          productBaseUrl: PRODUCT_BASE,
          version: '2.5',
        },
        urls: {
          home: '__PLACEHOLDER__/',
          workflows: '__PLACEHOLDER__/workflows',
        },
      })
    ).toBe('https://example.invalid/docs/2.5/__PLACEHOLDER__/workflows')
  })

  it('normalizes productBaseUrl missing trailing slash', () => {
    expect(
      resolveDocUrl('workflows', {
        mode: 'extended',
        version: '2.5',
        config: {
          communityBaseUrl: COMMUNITY_README,
          productBaseUrl: 'https://example.invalid/docs/{version}',
          version: '2.5',
        },
        urls: { home: '', workflows: 'workflows' },
      })
    ).toBe('https://example.invalid/docs/2.5/workflows')
  })

  it('normalizes path with leading slash', () => {
    expect(
      resolveDocUrl('workflows', {
        mode: 'extended',
        version: '2.5',
        config: {
          communityBaseUrl: COMMUNITY_README,
          productBaseUrl: PRODUCT_BASE,
          version: '2.5',
        },
        urls: { home: '', workflows: '/workflows' },
      })
    ).toBe('https://example.invalid/docs/2.5/workflows')
  })

  it.each([
    { label: 'configured product home', urls: { home: 'getting-started' }, expectedPath: 'getting-started' },
    { label: 'product documentation base', urls: {}, expectedPath: '' },
  ])('falls back to the $label when the requested page has no path', ({ urls, expectedPath }) => {
    expect(
      resolveDocUrl('workflows', {
        mode: 'extended',
        version: '2.5',
        config: { communityBaseUrl: COMMUNITY_README, productBaseUrl: PRODUCT_BASE, version: '2.5' },
        urls,
      })
    ).toBe(`https://example.invalid/docs/2.5/${expectedPath}`)
  })
})

describe('useDocLink', () => {
  it('returns community README by default', () => {
    const { result } = renderHook(() => useDocLink('workflows'), { wrapper })

    expect(result.current).toBe(COMMUNITY_README)
  })

  it('falls back to community README in extended mode when productBaseUrl is absent', () => {
    vi.stubEnv('VITE_EXTENDED', 'true')

    const { result } = renderHook(() => useDocLink('workflows'), { wrapper })

    expect(result.current).toBe(COMMUNITY_README)

    vi.unstubAllEnvs()
  })
})
