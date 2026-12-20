import { expect, test } from '@playwright/test';
import { apiAs } from '../helpers/api.js';
import { awaitingPlan, createEnvironment } from '../helpers/lifecycle.js';
import { signIn } from '../helpers/ui.js';

// E2E-06: the viewer dave cannot approve or delete. The actions are hidden, and a direct API call answers 403.
test('E2E-06 a viewer sees no approve or delete action and the API refuses both', async ({ page }) => {
  const carol = await apiAs('carol');
  const env = await createEnvironment(carol, 'sim');
  const plan = await awaitingPlan(carol, env.id);
  await carol.dispose();

  await signIn(page, 'dave');
  await page.goto(`/o/acme/environments/${env.id}/plans/${plan.id as string}`);
  await expect(page.getByText('Awaiting approval', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Review and approve' })).toHaveCount(0);
  await expect(page.getByText('Your role cannot approve plans.')).toBeVisible();

  await page.goto(`/o/acme/environments/${env.id}`);
  await expect(page.getByRole('heading', { level: 1, name: env.name })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Actions' })).toHaveCount(0);

  const dave = await apiAs('dave');
  const approve = await dave.send('POST', `{org}/plans/${plan.id as string}/approvals`, {
    executionPlanDigest: (plan.executionPlan as { executionPlanDigest: string }).executionPlanDigest,
    acknowledgedCostUsdPerHour: '0',
    applyImmediately: false,
  });
  expect(approve.status).toBe(403);
  const remove = await dave.send('DELETE', `{org}/environments/${env.id}`);
  expect(remove.status).toBe(403);
  await dave.dispose();
});
