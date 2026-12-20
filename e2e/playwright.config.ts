import { defineConfig, devices } from '@playwright/test';

/**
 * The journeys of SCREENS.md ("Playwright journeys"). Run through `pnpm test:e2e`, which starts the e2e stack
 * (scripts/e2e.mjs) and sets E2E_WEB_URL and E2E_API_URL. Chromium only, one worker (the journeys share one
 * seeded database), no retries, a trace when a test fails.
 */
export default defineConfig({
  testDir: './journeys',
  outputDir: './.results',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 120_000,
  expect: { timeout: 30_000 },
  reporter: [['list'], ['json', { outputFile: './.results/report.json' }]],
  globalSetup: './global-setup.ts',
  use: {
    baseURL: process.env.E2E_WEB_URL ?? 'http://localhost:3100',
    headless: true,
    trace: 'retain-on-failure',
    actionTimeout: 30_000,
    navigationTimeout: 30_000,
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
