import babel from '@rolldown/plugin-babel'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

const isCI = process.env.CI === 'true'
const isShardedCoverage = isCI && Boolean(process.env.VITEST_COVERAGE_DIR)

// https://vitest.dev/config/
export default defineConfig({
  plugins: [react(), babel({ presets: [reactCompilerPreset()] })],
  test: {
    globals: true,
    environment: 'happy-dom',
    setupFiles: './src/test/setup.ts',
    css: true,
    mockReset: true,
    // One-off flaky tests get a single retry in CI, mirroring the Playwright
    // E2E policy; locally they fail fast instead.
    retry: isCI ? 1 : 0,
    // Halve per-file worker parallelism outside CI: many-core dev boxes starve
    // timing-sensitive tests (msw handler races, polling waits) when vitest
    // runs one worker per file at full core count. CI runners keep the default.
    ...(isCI ? {} : { maxWorkers: '50%' }),
    exclude: ['**/node_modules/**', '**/dist/**', '**/e2e/**', '**/playwright.config.ts', '**/.tmp-xfail-int-*/**'],
    coverage: {
      provider: 'v8',
      reportsDirectory: process.env.VITEST_COVERAGE_DIR ?? 'coverage',
      reporter: isShardedCoverage ? ['json'] : ['text', 'json', 'json-summary', 'html', 'lcov'],
      exclude: [
        'node_modules/',
        'src/test/',
        '**/*.d.ts',
        '**/*.config.*',
        '**/mockData',
        'dist/',
        'e2e/',
        '**/*.test.{ts,tsx}',
        '**/*.spec.{ts,tsx}',
        '**/*.stories.*',
        '**/tanstackRouteTree.tsx',
      ],
    },
  },
})
