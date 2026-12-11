import { defineConfig } from 'vitest/config';

// The specification pack lives in Instructions/ (git-ignored); never scan it for tests.
const commonExclude = ['**/node_modules/**', 'Instructions/**'];

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          environment: 'node',
          include: ['**/test/**/*.test.ts', '**/test/**/*.test.tsx', 'test/**/*.test.ts'],
          exclude: [...commonExclude, '**/*.int.test.ts', '**/*.docker.test.ts', '**/e2e/**', 'fixtures/**'],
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
          name: 'docker',
          include: ['**/*.docker.test.ts'],
          exclude: commonExclude,
          testTimeout: 600000,
        },
      },
    ],
  },
});
