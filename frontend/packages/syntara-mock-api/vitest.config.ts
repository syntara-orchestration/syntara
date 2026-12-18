import { defineConfig } from 'vitest/config'

// https://vitest.dev/config/
const isCI = process.env.CI === 'true'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // Mirrors the Playwright and syntara-ui vitest retry policy: one retry in
    // CI for one-off flakes, fail fast locally.
    retry: isCI ? 1 : 0,
    include: ['src/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
  },
})
