/**
 * Test double for the network layer that lets a test decide *when* each HTTP request resolves.
 *
 * Unlike mocking a hook, this keeps the real `workflowClient` (openapi-fetch + openapi-react-query)
 * and the real TanStack Query cache in play, so loading/placeholder/fetching semantics behave exactly
 * as in the app. Install it with `vi.hoisted` so it is in place before `client.tsx` creates its
 * fetch clients (openapi-fetch captures `globalThis.fetch` at creation time):
 *
 *   const network = await vi.hoisted(async () => (await import('../../test/deferredFetch')).installDeferredFetch())
 */

export type DeferredRequest = {
  readonly url: URL
  readonly method: string
  /** True once the test has responded to (or failed) the request. */
  readonly isSettled: () => boolean
  /** Resolve the request with a JSON body. */
  readonly respondJson: (body: unknown, status?: number) => void
  /** Reject the request with a network error. */
  readonly fail: (error?: Error) => void
}

export type DeferredFetch = {
  /** Every request issued so far, in order. */
  readonly requests: DeferredRequest[]
  /** Requests that have not been responded to yet. */
  readonly pending: () => DeferredRequest[]
  /** Forget recorded requests (call between tests). */
  readonly reset: () => void
}

export function installDeferredFetch(): DeferredFetch {
  const requests: DeferredRequest[] = []

  const deferredFetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    new Promise<Response>((resolve, reject) => {
      const request = input instanceof Request ? input : new Request(input, init)
      let settled = false
      requests.push({
        url: new URL(request.url),
        method: request.method,
        isSettled: () => settled,
        respondJson: (body, status = 200) => {
          settled = true
          resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))
        },
        fail: (error = new Error('Network request failed')) => {
          settled = true
          reject(error)
        },
      })
    })

  globalThis.fetch = deferredFetch

  return {
    requests,
    pending: () => requests.filter((request) => !request.isSettled()),
    reset: () => {
      requests.length = 0
    },
  }
}
