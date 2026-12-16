import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { HttpHandler } from 'msw'
import { describe, expect, it } from 'vitest'

import { handlers } from './handlers'

/**
 * Guard: every endpoint the UI consumes must have a mock handler.
 *
 * The UI reaches the API only through the typed openapi-fetch / openapi-react-query
 * clients in `syntara-ui/src/client.tsx`, where each call passes the HTTP method and a
 * STRING-LITERAL path (the path type is pinned to the generated OpenAPI `paths`, so it
 * cannot be a template). That lets us statically enumerate the endpoints the UI calls
 * and assert each has a handler here. The check fails when a handler is removed - the
 * sub-workflow output-contract handler was dropped in a merge and nothing caught it
 * because this handler set is hand-maintained - or when a new UI endpoint is added with
 * no mock.
 *
 * Deliberately small and dependency-free: Node fs + regex over the UI source, plus MSW's
 * own `handler.info`. It is not a full static analyser. Known limits: it reads the three
 * client call shapes below, ignores commented-out code, and cannot see endpoints reached
 * by raw `fetch()` outside the typed clients.
 */

const here = dirname(fileURLToPath(import.meta.url))
const UI_SRC = resolve(here, '../../syntara-ui/src')
const CLIENT_FILE = join(UI_SRC, 'client.tsx')

/**
 * Endpoints the UI calls that intentionally have no mock handler. Each entry is a
 * pre-existing gap unrelated to the sub-workflow change, listed narrowly (one exact
 * operation each) so the guard stays green while still failing for any NEW unmocked
 * endpoint. The "documented gaps stay honest" test asserts each remains both a real UI
 * operation and genuinely unmocked, so a fixed or removed gap trips the suite.
 */
const DOCUMENTED_UNMOCKED: ReadonlyArray<{ op: string; reason: string }> = [
  {
    op: 'get /api/v1/projects/_/approvals',
    reason:
      'Pre-existing gap: the project-scoped approvals list has no mock handler ' +
      '(only /approvals and /approvals/:id are mocked). Unrelated to the sub-workflow change.',
  },
  {
    op: 'get /api/v1/proxies/aap/labels',
    reason:
      'Pre-existing gap: the AAP "labels" proxy has no mock handler ' +
      '(the other AAP proxy resources are mocked). Unrelated to the sub-workflow change.',
  },
  {
    op: 'post /api/v1/auth/ws_ticket',
    reason: 'WebSocket auth ticket; outside the mocked REST surface exercised by the UI test suite.',
  },
]

const PARAM = '\u0001'
const WILDCARD = '\u0002'

/** Collapse path params (`{id}`, `:id`) to `_` and drop query string / trailing slash. */
function canonicalPath(path: string): string {
  const noQuery = path.split('?')[0].replace(/\/+$/, '')
  return noQuery.replace(/\{[^}]+\}/g, '_').replace(/:[A-Za-z0-9_]+/g, '_') || '/'
}

function opKey(method: string, path: string): string {
  return `${method.toLowerCase()} ${canonicalPath(path)}`
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')
}

/** Map each exported client (e.g. `workflowClient`) to its fetch-client baseUrl. */
function clientBaseUrls(): Map<string, string> {
  const src = readFileSync(CLIENT_FILE, 'utf8')
  const fetchBase = new Map<string, string>()
  for (const m of src.matchAll(/(\w+FetchClient)\s*=\s*createFetchClient<[^>]+>\(\{([\s\S]*?)\}\)/g)) {
    const base = /baseUrl:\s*'([^']+)'/.exec(m[2])
    if (base) fetchBase.set(m[1], base[1])
  }
  const clientBase = new Map<string, string>()
  for (const m of src.matchAll(/export const (\w+Client)\s*=\s*createClient\((\w+)\)/g)) {
    clientBase.set(m[1], fetchBase.get(m[2]) ?? '/api/v1/')
  }
  return clientBase
}

/** Join a client baseUrl with a relative path, leaving already-absolute (`/api/...`) paths as-is. */
function fullPath(baseUrl: string, path: string): string {
  if (path.startsWith('/api/')) return path
  return `${baseUrl.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`
}

function listSourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') files.push(...listSourceFiles(join(dir, entry.name)))
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|stories)\.(ts|tsx)$/.test(entry.name)) {
      files.push(join(dir, entry.name))
    }
  }
  return files
}

/** Statically extract every API operation the UI calls through the typed clients. */
function extractUiOperations(): Set<string> {
  const base = clientBaseUrls()
  const ops = new Set<string>()
  const add = (method: string, client: string, path: string): void => {
    ops.add(opKey(method, fullPath(base.get(client) ?? '/api/v1/', path)))
  }
  for (const file of listSourceFiles(UI_SRC)) {
    const src = stripComments(readFileSync(file, 'utf8'))
    for (const m of src.matchAll(
      /(\w+Client)\.(?:useQuery|useMutation|useInfiniteQuery|useSuspenseQuery)\(\s*'([a-z]+)'\s*,\s*'([^']+)'/g
    )) {
      add(m[2], m[1], m[3])
    }
    for (const m of src.matchAll(/(\w+Client)\.(GET|POST|PUT|PATCH|DELETE)\(\s*'([^']+)'/g)) {
      add(m[2], m[1], m[3])
    }
    for (const m of src.matchAll(/useFilteredQuery\(\{([\s\S]*?)\}\s*\)/g)) {
      const block = m[1]
      const client = /client:\s*(\w+Client)/.exec(block)
      const method = /method:\s*'([a-z]+)'/.exec(block)
      const path = /path:\s*'([^']+)'/.exec(block)
      if (client && method && path) add(method[1], client[1], path[1])
    }
  }
  return ops
}

/** Turn each registered MSW path into a method-aware matcher (`{id}`/`:id` -> one segment, `*` -> any). */
function toMatchers(set: readonly HttpHandler[]): Array<{ method: string; re: RegExp }> {
  const matchers: Array<{ method: string; re: RegExp }> = []
  for (const handler of set) {
    const { method, path } = handler.info
    if (typeof method !== 'string' || typeof path !== 'string') continue
    const marked = path
      .split('?')[0]
      .replace(/\/+$/, '')
      .replace(/\{[^}]+\}/g, PARAM)
      .replace(/:[A-Za-z0-9_]+/g, PARAM)
      .replace(/\*/g, WILDCARD)
    const escaped = marked.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const source = escaped.split(PARAM).join('[^/]+').split(WILDCARD).join('.*')
    matchers.push({ method: method.toLowerCase(), re: new RegExp(`^${source}$`) })
  }
  return matchers
}

function uncovered(
  ops: Iterable<string>,
  matchers: Array<{ method: string; re: RegExp }>,
  excluded: ReadonlySet<string>
): string[] {
  const gaps: string[] = []
  for (const op of ops) {
    if (excluded.has(op)) continue
    const [method, path] = op.split(' ')
    if (!matchers.some((h) => h.method === method && h.re.test(path))) gaps.push(op)
  }
  return gaps.sort()
}

describe('mock-api UI endpoint coverage', () => {
  const EXCLUDED = new Set(DOCUMENTED_UNMOCKED.map((entry) => entry.op))

  it('provides a mock handler for every endpoint the UI calls', () => {
    const gaps = uncovered(extractUiOperations(), toMatchers(handlers), EXCLUDED)
    expect(gaps).toEqual([])
  })

  it('keeps the documented coverage gaps honest (still UI-called, still unmocked)', () => {
    const ops = extractUiOperations()
    const matchers = toMatchers(handlers)
    for (const { op } of DOCUMENTED_UNMOCKED) {
      expect(ops.has(op), `${op} is no longer a UI operation; drop it from DOCUMENTED_UNMOCKED`).toBe(true)
      expect(uncovered([op], matchers, new Set()), `${op} now has a handler; drop it from DOCUMENTED_UNMOCKED`).toEqual(
        [op]
      )
    }
  })

  it('fails when a required handler is removed (the dropped sub-workflow output-contract handler)', () => {
    const ops = extractUiOperations()
    const target = [...ops].find((op) => op.includes('check_subworkflow_output_contract_changes'))
    expect(target, 'the UI should call the output-contract endpoint').toBeDefined()

    // Covered by the real handler set today.
    expect(uncovered([target as string], toMatchers(handlers), new Set())).toEqual([])

    // Simulate the merge regression (handler dropped): the guard now flags it.
    const withoutHandler = handlers.filter(
      (h) => !(typeof h.info.path === 'string' && h.info.path.includes('check_subworkflow_output_contract_changes'))
    )
    expect(uncovered([target as string], toMatchers(withoutHandler), new Set())).toEqual([target])
  })
})
