import Fuse, { type FuseOptionKey } from 'fuse.js'
import { useMemo, useState } from 'react'

// 0 = exact match only; 1 = match anything. ~0.4 tolerates minor typos without
// returning near-arbitrary results for unrelated queries.
const FUSE_THRESHOLD = 0.4

export function useFuse<T>(sourceItems: T[], keys: FuseOptionKey<T>[]) {
  const [search, setSearch] = useState('')

  const fuse = useMemo(
    () =>
      new Fuse(sourceItems, {
        keys,
        threshold: FUSE_THRESHOLD,
        // Match labels regardless of where the query appears in the string.
        ignoreLocation: true,
      }),
    [sourceItems, keys]
  )

  const items = useMemo(
    () => (search ? fuse.search(search).map((result) => result.item) : sourceItems),
    [search, sourceItems, fuse]
  )

  return { search, setSearch, items }
}
