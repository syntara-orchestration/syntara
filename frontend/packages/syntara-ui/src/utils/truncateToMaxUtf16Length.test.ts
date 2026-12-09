import { describe, expect, it } from 'vitest'

import { isWellFormedUtf16String, truncateToMaxUtf16Length, truncateWithSuffix } from './truncateToMaxUtf16Length'

describe('truncateToMaxUtf16Length', () => {
  it('returns the input when within the limit', () => {
    expect(truncateToMaxUtf16Length('Copy of Step', 255)).toBe('Copy of Step')
  })

  it('does not end on a lone high surrogate when truncating astral text', () => {
    const emoji = '😀'
    const longName = emoji.repeat(124)
    const withPrefix = `Copy of ${longName}`

    expect(withPrefix.length).toBe(256)

    const result = truncateToMaxUtf16Length(withPrefix, 255)

    expect(result.length).toBeLessThanOrEqual(255)
    expect(isWellFormedUtf16String(result)).toBe(true)
  })
})

describe('isWellFormedUtf16String', () => {
  it('rejects a lone high surrogate at the end', () => {
    expect(isWellFormedUtf16String('\uD800')).toBe(false)
  })
})

describe('truncateWithSuffix', () => {
  it('keeps prefix and suffix within maxLen without splitting surrogates', () => {
    const emoji = '😀'
    const prefix = truncateToMaxUtf16Length(`Copy of ${emoji.repeat(124)}`, 255)
    const result = truncateWithSuffix(prefix, '2', 255)

    expect(result.length).toBeLessThanOrEqual(255)
    expect(result.endsWith('2')).toBe(true)
    expect(isWellFormedUtf16String(result)).toBe(true)
  })
})
