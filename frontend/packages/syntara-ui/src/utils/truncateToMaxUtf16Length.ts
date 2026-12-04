/**
 * Truncate to at most `maxLen` UTF-16 code units (same as `String.length` and
 * `validateNameLength`) without ending on an unpaired surrogate.
 */
export function truncateToMaxUtf16Length(value: string, maxLen: number): string {
  if (maxLen <= 0) return ''
  if (value.length <= maxLen) return value

  let end = maxLen
  const lastCode = value.charCodeAt(end - 1)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1
  }
  return value.slice(0, end)
}

/** Fit `prefix + suffix` within `maxLen` code units with a well-formed prefix. */
export function truncateWithSuffix(prefix: string, suffix: string, maxLen: number): string {
  const maxPrefixLen = maxLen - suffix.length
  if (maxPrefixLen <= 0) {
    return truncateToMaxUtf16Length(suffix, maxLen)
  }
  return truncateToMaxUtf16Length(prefix, maxPrefixLen) + suffix
}

/** Returns false when the string contains an unpaired UTF-16 surrogate. */
export function isWellFormedUtf16String(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 >= value.length) return false
      const next = value.charCodeAt(index + 1)
      if (next < 0xdc00 || next > 0xdfff) return false
      index++
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false
    }
  }
  return true
}
