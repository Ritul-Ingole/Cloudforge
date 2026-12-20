import { expect, test } from '@playwright/test';
import { apiAs } from '../helpers/api.js';
import { createEnvironment } from '../helpers/lifecycle.js';
import { signIn } from '../helpers/ui.js';

// E2E-07: cross-organization URL guess. Eve (globex) opens an acme environment URL and gets the not-found page.
test('E2E-07 a member of another organization gets the not-found page for an acme URL', async ({ page }) => {
  const alice = await apiAs('alice');
  const env = await createEnvironment(alice, 'sim');
  await alice.dispose();

  await signIn(page, 'eve');
  await expect(page).toHaveURL(/\/o\/globex/);
  await page.goto(`/o/acme/environments/${env.id}`);
  await expect(page.getByText('Page not found')).toBeVisible();
  await expect(
    page.getByText('The page does not exist, or you are not a member of that organization.'),
  ).toBeVisible();
  await expect(page.getByText(env.name)).toHaveCount(0);

  // The API agrees: the acme environment is not reachable with eve's session.
  const eve = await apiAs('eve', 'globex');
  const guess = await eve.get(`/v1/orgs/${alice.orgId}/environments/${env.id}`);
  expect([403, 404]).toContain(guess.status);
  await eve.dispose();
});
