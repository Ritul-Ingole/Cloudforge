import { expect, test } from '@playwright/test';
import { unique } from '../helpers/api.js';
import { signIn } from '../helpers/ui.js';

// E2E-02: connect the fixture demo-notes → project → analysis. The graph shows 3 nodes and the honest label
// "Local fixture — not connected to GitHub". The demo seed already connected demo-notes, so the wizard reuses
// that repository instead of connecting it a second time.
test('E2E-02 a project from the demo-notes fixture is analyzed and shows its graph', async ({ page }) => {
  await signIn(page, 'alice');
  await page.goto('/o/acme/projects/new');
  await page.getByRole('tab', { name: 'Local fixture' }).click();
  await page.getByRole('radio', { name: /demo-notes/ }).check();
  await page.getByRole('button', { name: 'Continue' }).click();

  await expect(page.getByText('Local fixture — not connected to GitHub')).toBeVisible();
  const name = unique('Notes e2e');
  await page.getByLabel('Name').fill(name);
  await page.getByLabel('Slug').fill(name.toLowerCase().replace(/[^a-z0-9]+/g, '-'));
  await page.getByRole('button', { name: 'Create project' }).click();

  await page.getByRole('button', { name: 'Run analysis' }).click();
  // The wizard opens the project once the server reports the analysis as finished.
  await expect(page).toHaveURL(/\/o\/acme\/projects\/[0-9a-f-]+\?tab=analysis$/);
  const graph = page.getByRole('region', { name: 'Analysis graph' });
  await expect(graph.getByRole('group', { name: /, (Postgres database|container service), / })).toHaveCount(
    3,
  );
  const components = page.getByRole('table', { name: 'Components in the analysis graph', exact: true });
  await expect(components.getByRole('row')).toHaveCount(4);

  await page.getByRole('tab', { name: 'Overview' }).click();
  await expect(page.getByText('Local fixture — not connected to GitHub')).toBeVisible();
});
