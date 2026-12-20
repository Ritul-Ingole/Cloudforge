/// <reference lib="dom" />
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { apiAs, expectStatus } from '../helpers/api.js';
import { expectNoSeriousViolations } from '../helpers/axe.js';
import { notesProject, readyEnvironment, until } from '../helpers/lifecycle.js';
import { signIn } from '../helpers/ui.js';

// E2E-10: accessibility. axe (wcag2a, wcag2aa) finds no serious or critical violation on each screen, in the
// light and in the dark theme. One test per screen and theme, so a failure on one screen does not hide the others.
// S-07 (project detail with the analysis graph) is an addition to the pack list of SCREENS.md, recorded in the
// CF-061 handoff: it is the screen that draws the React Flow graph of an analysis.

type Env = Awaited<ReturnType<typeof readyEnvironment>>;
let env: Env;
let projectId: string;

test.beforeAll(async () => {
  const alice = await apiAs('alice');
  env = await readyEnvironment(alice, 'sim');
  // S-07 needs a finished analysis on the project so the graph is drawn. Run one if the project has none.
  const project = await notesProject(alice);
  projectId = project.id;
  const current = (await alice.get(`{org}/projects/${projectId}`)).body as {
    latestAnalysis: { status: string } | null;
  };
  if (current.latestAnalysis?.status !== 'succeeded') {
    const run = await alice.send('POST', `{org}/projects/${projectId}/analyses`, {});
    expectStatus(run, 202, 'create analysis for S-07');
    const analysisId = (run.body as { analysis: { id: string } }).analysis.id;
    await until(
      async () => ((await alice.get(`{org}/analyses/${analysisId}`)).body as { status: string }).status,
      (s: string) => s === 'succeeded',
      'the analysis for S-07',
    );
  }
  await alice.dispose();
});

type Theme = 'light' | 'dark';

function themed(page: Page, theme: Theme) {
  return page.addInitScript((value) => {
    window.localStorage.setItem('theme', value);
  }, theme);
}

async function expectTheme(page: Page, theme: Theme) {
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b).*$/);
}

for (const theme of ['light', 'dark'] as const) {
  test.describe(`E2E-10 accessibility, ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await themed(page, theme);
    });

    test(`S-01 sign-in (${theme})`, async ({ page }) => {
      await page.goto('/sign-in');
      await expect(page.getByRole('heading', { name: 'Sign in to CloudForge' })).toBeVisible();
      await expectTheme(page, theme);
      await expectNoSeriousViolations(page, `S-01 (${theme})`);
    });

    test(`S-04 overview (${theme})`, async ({ page }) => {
      await signIn(page, 'alice');
      await page.goto('/o/acme');
      await expect(page.getByRole('heading', { level: 2 }).first()).toBeVisible();
      await expectTheme(page, theme);
      await expectNoSeriousViolations(page, `S-04 (${theme})`);
    });

    test(`S-07 project analysis with the graph (${theme})`, async ({ page }) => {
      await signIn(page, 'alice');
      await page.goto(`/o/acme/projects/${projectId}?tab=analysis`);
      await expect(page.getByRole('region', { name: 'Analysis graph' })).toBeVisible();
      await expectTheme(page, theme);
      await expectNoSeriousViolations(page, `S-07 (${theme})`);
    });

    test(`S-11 environments (${theme})`, async ({ page }) => {
      await signIn(page, 'alice');
      await page.goto('/o/acme/environments');
      await expect(page.getByRole('link', { name: env.name })).toBeVisible();
      await expectTheme(page, theme);
      await expectNoSeriousViolations(page, `S-11 (${theme})`);
    });

    test(`S-13 environment detail (${theme})`, async ({ page }) => {
      await signIn(page, 'alice');
      await page.goto(`/o/acme/environments/${env.id}`);
      await expect(page.getByRole('heading', { level: 1, name: env.name })).toBeVisible();
      await expectTheme(page, theme);
      await expectNoSeriousViolations(page, `S-13 (${theme})`);
    });

    test(`S-14 plan review (${theme})`, async ({ page }) => {
      await signIn(page, 'alice');
      await page.goto(`/o/acme/environments/${env.id}/plans/${env.planId}`);
      await expect(page.getByRole('heading', { level: 1, name: `Plan for ${env.name}` })).toBeVisible();
      await expectTheme(page, theme);
      await expectNoSeriousViolations(page, `S-14 (${theme})`);
    });

    test(`S-15 operation detail (${theme})`, async ({ page }) => {
      await signIn(page, 'alice');
      await page.goto(`/o/acme/operations/${env.operationId}`);
      await expect(page.getByRole('heading', { level: 1, name: 'Apply operation' })).toBeVisible();
      await expectTheme(page, theme);
      await expectNoSeriousViolations(page, `S-15 (${theme})`);
    });
  });
}
