/// <reference lib="dom" />
import { expect, test } from '@playwright/test';
import { signIn } from '../helpers/ui.js';

// E2E-01: dev login as alice → overview. Session cookie set; organization name visible.
test('E2E-01 dev login as alice opens the organization overview', async ({ page, context }) => {
  await signIn(page, 'alice');
  await expect(page).toHaveURL(/\/o\/acme$/);
  await expect(
    page.getByRole('banner').getByRole('button', { name: /^Organization: Acme Demo/ }),
  ).toBeVisible();
  const cookies = await context.cookies();
  const session = cookies.find((c) => c.httpOnly && c.name.toLowerCase().includes('session'));
  expect(session, 'an httpOnly session cookie is set').toBeDefined();
  // Nothing about the session is kept in browser storage.
  const stored = await page.evaluate(() => Object.keys(window.localStorage));
  expect(stored.every((key) => ['theme', 'cf:sidebar', 'cf:last-org'].includes(key))).toBe(true);
});
