import { expect, test } from '@playwright/test';
import { apiAs } from '../helpers/api.js';
import { approve, awaitingPlan, createEnvironment } from '../helpers/lifecycle.js';
import { signIn } from '../helpers/ui.js';

// E2E-08: failure path. The simulated target "sim-faulty" fails its health check (global setup): the
// environment ends "Failed" and the operation shows HEALTH_CHECK_FAILED. The diagnosis step needs the AI
// diagnosis of CF-072.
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

  test.fixme('the diagnosis panel works with the mock AI', () => {
    // enabled in CF-072
  });
});
