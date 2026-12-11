import { describe, expect, it, vi } from 'vitest'

import { fetchAllPages, fetchAllPagesWithCompleteness, MAX_ITEMS, MAX_PAGE_SIZE, MAX_PAGES } from './fetchAllPages'

describe('fetchAllPages', () => {
  it('fetches a single page when no next cursor', async () => {
    const items = [{ id: '1' }, { id: '2' }]
    const fetchPage = vi.fn().mockResolvedValue({
      data: { resources: items, next: null },
    })

    const result = await fetchAllPages(fetchPage)

    expect(result).toEqual(items)
    expect(fetchPage).toHaveBeenCalledTimes(1)
    expect(fetchPage).toHaveBeenCalledWith(undefined)
  })

  it('follows cursor through multiple pages', async () => {
    const page1 = [{ id: '1' }]
    const page2 = [{ id: '2' }]
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({ data: { resources: page1, next: 'cursor-1' } })
      .mockResolvedValueOnce({ data: { resources: page2, next: null } })

    const result = await fetchAllPages(fetchPage)

    expect(result).toEqual([...page1, ...page2])
    expect(fetchPage).toHaveBeenCalledTimes(2)
    expect(fetchPage).toHaveBeenNthCalledWith(2, 'cursor-1')
  })

  it('throws when API returns an error', async () => {
    const fetchPage = vi.fn().mockResolvedValue({
      data: undefined,
      error: { detail: 'Unauthorized' },
    })

    await expect(fetchAllPages(fetchPage)).rejects.toThrow('{"detail":"Unauthorized"}')
  })

  it('throws on cursor loop', async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({ data: { resources: [{ id: '1' }], next: 'same' } })
      .mockResolvedValueOnce({ data: { resources: [{ id: '2' }], next: 'same' } })

    await expect(fetchAllPages(fetchPage)).rejects.toThrow('Detected pagination cursor loop: same')
  })

  it('exports limits', () => {
    expect(MAX_PAGE_SIZE).toBe(100)
    expect(MAX_PAGES).toBe(50)
    expect(MAX_ITEMS).toBe(5_000)
  })

  it('stops when MAX_PAGES exhausted', async () => {
    let n = 0
    const fetchPage = vi.fn().mockImplementation(() => {
      n += 1
      return Promise.resolve({
        data: { resources: [{ id: String(n) }], next: `c-${n}` },
      })
    })

    await expect(fetchAllPages(fetchPage)).rejects.toThrow(`Pagination exceeded safety limit of ${MAX_PAGES} pages`)
    expect(fetchPage).toHaveBeenCalledTimes(MAX_PAGES)
  })

  it('stops and warns when MAX_ITEMS cap is reached', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const bigPage = Array.from({ length: MAX_ITEMS + 1 }, (_, i) => ({ id: String(i) }))
    const fetchPage = vi.fn().mockResolvedValueOnce({
      data: { resources: bigPage, next: 'more' },
    })

    const result = await fetchAllPages(fetchPage)

    expect(result).toHaveLength(MAX_ITEMS)
    expect(fetchPage).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(`reached ${MAX_ITEMS} items`))
    warnSpy.mockRestore()
  })

  it('throws when response has no data', async () => {
    const fetchPage = vi.fn().mockResolvedValue({ data: undefined })

    await expect(fetchAllPages(fetchPage)).rejects.toThrow('Empty response')
  })

  it('handles pages with undefined resources field', async () => {
    const fetchPage = vi.fn().mockResolvedValue({
      data: { resources: undefined, next: null },
    })

    const result = await fetchAllPages(fetchPage)

    expect(result).toEqual([])
  })

  it('clamps exactly at MAX_ITEMS across multiple pages', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const halfMax = Math.ceil(MAX_ITEMS / 2)
    const page1 = Array.from({ length: halfMax }, (_, i) => ({ id: `a-${i}` }))
    const page2 = Array.from({ length: halfMax }, (_, i) => ({ id: `b-${i}` }))

    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({ data: { resources: page1, next: 'c1' } })
      .mockResolvedValueOnce({ data: { resources: page2, next: 'c2' } })

    const result = await fetchAllPages(fetchPage)

    expect(result).toHaveLength(MAX_ITEMS)
    expect(fetchPage).toHaveBeenCalledTimes(2)
    expect(warnSpy).toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  it('reports incomplete when the item cap truncates a page', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const resources = Array.from({ length: MAX_ITEMS + 1 }, (_, index) => ({ id: String(index) }))
    const fetchPage = vi.fn().mockResolvedValue({ data: { resources, next: 'more' } })

    const result = await fetchAllPagesWithCompleteness(fetchPage)

    expect(result).toEqual({ items: resources.slice(0, MAX_ITEMS), isComplete: false })
    expect(fetchPage).toHaveBeenCalledOnce()
    warnSpy.mockRestore()
  })

  it('reports incomplete when the page cap stops pagination', async () => {
    let pageIndex = 0
    const fetchPage = vi.fn().mockImplementation(() => {
      const currentPage = pageIndex
      pageIndex += 1
      return Promise.resolve({
        data: { resources: [{ id: String(currentPage) }], next: `cursor-${pageIndex}` },
      })
    })

    const result = await fetchAllPagesWithCompleteness(fetchPage)

    expect(result).toEqual({
      items: Array.from({ length: MAX_PAGES }, (_, index) => ({ id: String(index) })),
      isComplete: false,
    })
    expect(fetchPage).toHaveBeenCalledTimes(MAX_PAGES)
  })

  it('reports complete when the final page exactly fills the item cap', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchPage = vi.fn().mockImplementation((cursor: string | undefined) => {
      const pageIndex = cursor ? Number(cursor) : 0
      const resources = Array.from({ length: MAX_PAGE_SIZE }, (_, index) => ({
        id: String(pageIndex * MAX_PAGE_SIZE + index),
      }))
      const next = pageIndex < MAX_PAGES - 1 ? String(pageIndex + 1) : null
      return Promise.resolve({ data: { resources, next } })
    })

    const result = await fetchAllPagesWithCompleteness(fetchPage)

    expect(result).toEqual({
      items: Array.from({ length: MAX_ITEMS }, (_, index) => ({ id: String(index) })),
      isComplete: true,
    })
    expect(fetchPage).toHaveBeenCalledTimes(MAX_PAGES)
    warnSpy.mockRestore()
  })
})
