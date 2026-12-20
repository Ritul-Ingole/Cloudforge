import { expect, test } from '@playwright/test';
import { apiAs } from '../helpers/api.js';
import { readyEnvironment } from '../helpers/lifecycle.js';
import { signIn } from '../helpers/ui.js';

// E2E-05: delete an environment. Type-to-confirm; the status goes from "Deleting" to "Deleted".
test('E2E-05 deleting an environment needs its name and ends deleted', async ({ page }) => {
  const alice = await apiAs('alice');
  const env = await readyEnvironment(alice, 'sim-slow');
  await alice.dispose();

  await signIn(page, 'alice');
  await page.goto(`/o/acme/environments/${env.id}`);
  await expect(page.getByText('Ready', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Actions' }).click();
  await page.getByRole('menuitem', { name: 'Delete…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete this environment?' });
  const confirm = dialog.getByRole('button', { name: 'Delete environment' });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel('Type the environment name to confirm').fill(`${env.name}x`);
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel('Type the environment name to confirm').fill(env.name);
  await confirm.click();

  await expect(page.getByText(/^Requested: Deletion was requested\./)).toBeVisible();
  await expect(page.getByText('Deleting', { exact: true })).toBeVisible();
  await expect(page.getByText('Deleted', { exact: true })).toBeVisible();
});
