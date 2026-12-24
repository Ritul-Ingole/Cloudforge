import { expect, test } from '@playwright/test';
import { apiAs, expectStatus } from '../helpers/api.js';
import { expectNoSeriousViolations } from '../helpers/axe.js';
import { approve, awaitingPlan, createEnvironment, until } from '../helpers/lifecycle.js';
import { signIn } from '../helpers/ui.js';

// E2E-08: failure path. The simulated target "sim-faulty" fails its health check (global setup): the
// environment ends "Failed" and the operation shows HEALTH_CHECK_FAILED. The AI diagnosis (CF-072) of that
// operation, with the mock provider, is shown with its disclaimer, a "Possible cause" and evidence chips.

const DISCLAIMER = 'Advisory only — not a verified diagnosis.';

/** A failed apply operation of the faulty target: the environment, the plan approval and the wait for `failed`. */
async function failedOperation(): Promise<{ envId: string; operationId: string }> {
  const carol = await apiAs('carol');
  const env = await createEnvironment(carol, 'sim-faulty');
  const plan = await awaitingPlan(carol, env.id);
  const operationId = await approve(carol, plan);
  await until(
    async () => ((await carol.get(`{org}/operations/${operationId}`)).body as { status: string }).status,
    (status: string) => status === 'failed',
    'the faulty apply to fail',
  );
  await carol.dispose();
  return { envId: env.id, operationId };
}

test.describe('E2E-08 failure path', () => {
  test('a failed health check ends the environment failed with HEALTH_CHECK_FAILED', async ({ page }) => {
    const carol = await apiAs('carol');
    const env = await createEnvironment(carol, 'sim-faulty');
    const plan = await awaitingPlan(carol, env.id);
    const operationId = await approve(carol, plan);
    await carol.dispose();

    await signIn(page, 'carol');
    await page.goto(`/o/acme/environments/${env.id}`);
    await expect(page.getByText('Failed', { exact: true })).toBeVisible();
    await page.getByRole('tab', { name: 'Operations' }).click();
    await page.getByRole('link', { name: new RegExp(`^Apply ${operationId}$`) }).click();

    await expect(page.getByRole('heading', { level: 1, name: 'Apply operation' })).toBeVisible();
    const failure = page.getByRole('alert').filter({ hasText: 'This operation failed' });
    await expect(failure).toContainText('HEALTH_CHECK_FAILED');
    await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0);
  });

  test('the diagnosis panel works with the mock AI', async ({ page }) => {
    const { operationId } = await failedOperation();

    await signIn(page, 'carol');
    await page.goto(`/o/acme/operations/${operationId}`);
    await expect(page.getByRole('heading', { level: 1, name: 'Apply operation' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'AI diagnosis' })).toBeVisible();
    await expect(page.getByText('No diagnosis has been requested for this operation.')).toBeVisible();

    await page.getByRole('button', { name: 'Diagnose with AI' }).click();

    // The panel shows the server's disclaimer, a labelled possible cause and the evidence it cites.
    await expect(page.getByText(DISCLAIMER)).toBeVisible();
    await expect(page.getByText('Possible cause', { exact: true })).toBeVisible();
    await expect(page.getByText('Failure code HEALTH_CHECK_FAILED', { exact: true })).toBeVisible();
    // The simulated faulty apply writes no log lines, so the mock cites the field F:operation.failureCode (in the known
    // fact and in the hypothesis). A field chip is plain text; the log chip that scrolls the log viewer is covered by
    // the component tests of DiagnosisPanel.
    await expect(page.getByText('F:operation.failureCode', { exact: true })).toHaveCount(2);
    await expect(page.getByRole('button', { name: /^Go to log line/ })).toHaveCount(0);
    await expect(page.getByText('This operation wrote no log lines.')).toBeVisible();

    // Advice only: the operation is still failed and offers no new action.
    await expect(page.getByRole('alert').filter({ hasText: 'This operation failed' })).toContainText(
      'HEALTH_CHECK_FAILED',
    );
    const api = await apiAs('carol');
    const operation = await api.get(`{org}/operations/${operationId}`);
    expect((operation.body as { status: string }).status).toBe('failed');
    const list = await api.get(`{org}/operations/${operationId}/diagnoses`);
    expect(list.status).toBe(200);
    expect((list.body as unknown[]).length).toBe(1);
    await api.dispose();

    // A reload shows the stored diagnosis without asking again.
    await page.reload();
    await expect(page.getByText(DISCLAIMER)).toBeVisible();
  });
});

for (const theme of ['light', 'dark'] as const) {
  test(`E2E-08 the operation page with a diagnosis has no serious axe violations (${theme})`, async ({
    page,
  }) => {
    const { operationId } = await failedOperation();
    const carol = await apiAs('carol');
    expectStatus(
      await carol.send('POST', `{org}/operations/${operationId}/diagnoses`),
      201,
      'create a diagnosis',
    );
    await carol.dispose();

    await page.addInitScript((value) => {
      window.localStorage.setItem('theme', value);
    }, theme);
    await signIn(page, 'carol');
    await page.goto(`/o/acme/operations/${operationId}`);
    await expect(page.getByText(DISCLAIMER)).toBeVisible();
    await expect(page.getByText('Possible cause', { exact: true })).toBeVisible();
    await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b).*$/);
    await expectNoSeriousViolations(page, `S-15 with a diagnosis (${theme})`);
  });
}
