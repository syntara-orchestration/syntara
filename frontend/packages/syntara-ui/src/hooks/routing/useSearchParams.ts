import { useRouter, useRouterState } from '@tanstack/react-router'
import { useCallback, useMemo } from 'react'

import type { tanstackRouter } from '../../app/tanstackRouter'

export function useSearchParams(): readonly [URLSearchParams, (params: URLSearchParams, pathname?: string) => void] {
  const router = useRouter<typeof tanstackRouter>()
  const searchStr = useRouterState({ select: (s) => s.location.searchStr })

  const params = useMemo(() => new URLSearchParams(searchStr), [searchStr])

  const setParams = useCallback(
    (newParams: URLSearchParams, pathname = router.state.location.pathname) => {
      const newSearch = newParams.toString()
      const search = newSearch ? `?${newSearch}` : ''
      router.history.push(`${pathname}${search}`)
    },
    [router]
  )

  return [params, setParams] as const
}
