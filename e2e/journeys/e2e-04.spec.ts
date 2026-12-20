import { expect, test } from '@playwright/test';
import { apiAs, unique } from '../helpers/api.js';
import { createSpec, notesProject } from '../helpers/lifecycle.js';
import { signIn } from '../helpers/ui.js';

// E2E-04: create an environment on a simulated target → plan → approve → ready. Badges progress through the
// event stream (no reload), endpoints are listed, and nothing is shown as successful before "Ready".
test('E2E-04 an environment is created, approved and becomes ready without a reload', async ({ page }) => {
  const carol = await apiAs('carol');
  const project = await notesProject(carol);
  // "sim-slow" applies slowly enough to see "Provisioning" before "Ready" (global setup).
  const spec = await createSpec(carol, project.id, 'sim-slow');
  await carol.dispose();

  await signIn(page, 'carol');
  await page.goto(`/o/acme/environments/new?projectId=${project.id}&specId=${spec.id}`);
  await expect(page.getByLabel('Choose a branch')).toHaveValue('main');
  const name = unique('e2e-live');
  await page.getByLabel('Name').fill(name);
  await page.getByRole('button', { name: 'Create environment' }).click();

  await expect(page).toHaveURL(/\/o\/acme\/environments\/[0-9a-f-]+\/plans\/[0-9a-f-]+$/);
  const envId = /environments\/([0-9a-f-]+)\/plans/.exec(page.url())?.[1] ?? '';
  await expect(page.getByText('Awaiting approval', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Review and approve' }).click();
  const dialog = page.getByRole('dialog', { name: 'Approve plan' });
  await dialog.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(dialog).toBeHidden();
  // The answer is "Requested", never a success message.
  const requested = page.getByText(/^Requested: The plan is approved\. Applying was requested\./);
  await expect(requested).toBeVisible();
  await expect(page.getByText('Ready', { exact: true })).toHaveCount(0);

  await page.goto(`/o/acme/environments/${envId}`);
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
  await expect(page.getByRole('banner').getByText(/^Realtime updates:\s*Live$/)).toBeVisible();
  let loads = 0;
  page.on('load', () => {
    loads += 1;
  });
  await expect(page.getByText('Provisioning', { exact: true })).toBeVisible();
  // Before "Ready" no endpoint is offered.
  await expect(page.getByText('No endpoints are published yet.')).toBeVisible();
  await expect(page.getByText('Ready', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: /\(opens in a new tab\)$/ }).first()).toBeVisible();
  expect(loads, 'the page was not reloaded').toBe(0);
});
