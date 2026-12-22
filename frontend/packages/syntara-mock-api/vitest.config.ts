import { defineConfig } from 'vitest/config'

const mutationTimeoutValue = process.env.SYNTARA_MUTATION_VITEST_TIMEOUT_MS
const mutationTimeoutMs = mutationTimeoutValue === undefined ? undefined : Number(mutationTimeoutValue)

if (mutationTimeoutMs !== undefined && (!Number.isSafeInteger(mutationTimeoutMs) || mutationTimeoutMs < 1)) {
  throw new Error('SYNTARA_MUTATION_VITEST_TIMEOUT_MS must be a positive integer when set')
}

const mutationTimeoutOverrides =
  mutationTimeoutMs === undefined ? {} : { testTimeout: mutationTimeoutMs, hookTimeout: mutationTimeoutMs }

// https://vitest.dev/config/
const isCI = process.env.CI === 'true'

export default defineConfig({
  test: {
    ...mutationTimeoutOverrides,
    globals: true,
    environment: 'node',
    // Mirrors the Playwright and syntara-ui vitest retry policy: one retry in
    // CI for one-off flakes, fail fast locally.
    retry: isCI ? 1 : 0,
    include: ['src/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
  },
})
