import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { PluginOption } from 'vite';
import { defineConfig } from 'vitest/config';

// AWS isolation for every test run (CF-084, owner rule): no test may read AWS credentials, profiles or metadata.
// The config and credential files point at /dev/null, instance metadata is off, and every variable that the SDK
// default chain reads for credentials is set to an empty string (the SDK treats an empty value as unset).
export const AWS_TEST_ENV: Record<string, string> = {
  AWS_CONFIG_FILE: '/dev/null',
  AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
  AWS_EC2_METADATA_DISABLED: 'true',
  AWS_PROFILE: '',
  AWS_ACCESS_KEY_ID: '',
  AWS_SECRET_ACCESS_KEY: '',
  AWS_SESSION_TOKEN: '',
  AWS_CREDENTIAL_EXPIRATION: '',
  AWS_ROLE_ARN: '',
  AWS_WEB_IDENTITY_TOKEN_FILE: '',
  AWS_CONTAINER_CREDENTIALS_FULL_URI: '',
  AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '',
};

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
          env: AWS_TEST_ENV,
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
          env: AWS_TEST_ENV,
          environment: 'jsdom',
          include: ['test/**/*.test.{ts,tsx}'],
          setupFiles: ['./test/setup.ts'],
          exclude: [...commonExclude, '**/*.int.test.ts'],
        },
      },
      {
        test: {
          name: 'integration',
          env: AWS_TEST_ENV,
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
          env: AWS_TEST_ENV,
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
          env: AWS_TEST_ENV,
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
