import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { USERS } from './env.js';
import type { UserName } from './env.js';

/** Signs in through the dev login form of S-01 and waits for the organization overview (or onboarding). */
export async function signIn(page: Page, user: UserName): Promise<void> {
  await page.goto('/sign-in');
  await page.getByLabel('Email').selectOption(USERS[user]);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/o\/[a-z0-9-]+/);
}
