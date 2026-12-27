import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { PluginOption } from 'vite';
import { defineConfig } from 'vitest/config';

// The specification pack lives in Instructions/ (git-ignored); never scan it for tests.
const commonExclude = ['**/node_modules/**', 'Instructions/**'];

// The React plugin is a dependency of apps/web only; resolve it from there.
const webRequire = createRequire(new URL('./apps/web/package.json', import.meta.url));
const reactModule = (await import(pathToFileURL(webRequire.resolve('@vitejs/plugin-react')).href)) as {
  default: () => PluginOption;
};
const react = reactModule.default;

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          environment: 'node',
          include: ['**/test/**/*.test.ts', '**/test/**/*.test.tsx', 'test/**/*.test.ts'],
          // apps/web tests run once, in jsdom, in the `web` project.
          exclude: [
            ...commonExclude,
            'apps/web/**',
            'bench/**',
            '**/*.int.test.ts',
            '**/*.docker.test.ts',
            '**/e2e/**',
            'fixtures/**',
          ],
        },
      },
      {
        plugins: [react()],
        root: fileURLToPath(new URL('./apps/web/', import.meta.url)),
        test: {
          name: 'web',
          environment: 'jsdom',
          include: ['test/**/*.test.{ts,tsx}'],
          setupFiles: ['./test/setup.ts'],
          exclude: [...commonExclude, '**/*.int.test.ts'],
        },
      },
      {
        test: {
          name: 'integration',
          include: ['**/*.int.test.ts'],
          exclude: commonExclude,
          // Recreates and migrates the template database once per run (DATA_MODEL section 9).
          globalSetup: ['./packages/test-utils/src/global-setup.ts'],
          testTimeout: 30000,
        },
      },
      {
        test: {
          // Benchmark-style lifecycle tests (BM-005, BM-007). They also assert correctness.
          name: 'bench',
          include: ['bench/**/*.bench.test.ts'],
          exclude: commonExclude,
          globalSetup: ['./packages/test-utils/src/global-setup.ts'],
          fileParallelism: false,
          testTimeout: 600000,
          hookTimeout: 120000,
        },
      },
      {
        test: {
          name: 'docker',
          include: ['**/*.docker.test.ts'],
          exclude: commonExclude,
          // Real Docker and Terraform: one file at a time, with long timeouts (TEST_STRATEGY docker layer).
          fileParallelism: false,
          testTimeout: 900000,
          hookTimeout: 900000,
        },
      },
    ],
  },
});
