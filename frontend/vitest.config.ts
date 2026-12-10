import { defineConfig } from 'vitest/config'

const isCI = process.env.CI === 'true'

export default defineConfig({
  test: {
    globals: true,
    environment: 'happy-dom',
    mockReset: true,
    // One-off flaky tests get a single retry in CI, mirroring the Playwright
    // E2E policy; locally they fail fast instead.
    retry: isCI ? 1 : 0,
    // Halve per-file worker parallelism outside CI: many-core dev boxes starve
    // timing-sensitive tests at full core count. CI runners keep the default.
    ...(isCI ? {} : { maxWorkers: '50%' }),
    setupFiles: ['./packages/syntara-ui/src/test/setup.ts'],
    include: ['packages/*/src/**/*.{test,spec}.{js,jsx,ts,tsx}'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: ['node_modules/', '**/dist/', '**/*.config.*', '**/mockData', '**/*.d.ts'],
      cleanOnRerun: true, // Clean coverage before each run
      all: false, // Don't collect coverage from all files, only tested ones
    },
  },
  resolve: {
    alias: {
      '~': new URL('./packages', import.meta.url).pathname,
    },
  },
})
