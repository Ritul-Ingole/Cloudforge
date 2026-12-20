import { expect, test } from '@playwright/test';
import { apiAs, expectStatus, unique } from '../helpers/api.js';
import { notesProject, until } from '../helpers/lifecycle.js';
import { signIn } from '../helpers/ui.js';

// E2E-03: spec from analysis → edit TTL → save revision. Revision 2 is listed; an invalid edit shows an issue
// and disables Save.
test('E2E-03 a spec made from the analysis is edited and saved as revision 2', async ({ page }) => {
  const carol = await apiAs('carol');
  const project = await notesProject(carol);
  // The analysis itself is E2E-02's subject; here it is only a precondition.
  const run = await carol.send('POST', `{org}/projects/${project.id}/analyses`, {});
  expectStatus(run, 202, 'create analysis');
  const analysisId = (run.body as { analysis: { id: string } }).analysis.id;
  await until(
    async () => ((await carol.get(`{org}/analyses/${analysisId}`)).body as { status: string }).status,
    (s: string) => s === 'succeeded',
    'the analysis',
  );
  await carol.dispose();

  await signIn(page, 'carol');
  await page.goto(`/o/acme/projects/${project.id}?tab=specs`);
  await page.getByRole('button', { name: 'From analysis' }).click();
  const dialog = page.getByRole('dialog', { name: 'New spec from analysis' });
  const specName = unique('e2e-draft');
  await dialog.getByLabel('Spec name').fill(specName);
  await dialog.getByRole('button', { name: 'Create spec' }).click();
  await page.getByRole('link', { name: specName }).click();

  const ttl = page.getByLabel('Time to live (hours)');
  await expect(ttl).toBeVisible();
  const save = page.getByRole('button', { name: 'Save as new revision' });
  await expect(save).toBeDisabled();

  // An invalid edit: a port below 1024. The issue is listed and Save is off.
  const port = page.getByLabel(/^Port of /).first();
  const before = await port.inputValue();
  await port.fill('80');
  await page.getByRole('tab', { name: /^Issues/ }).click();
  await expect(page.getByRole('button', { name: /Error line \d+, column \d+/ }).first()).toBeVisible();
  await expect(save).toBeDisabled();
  await expect(page.getByText(/^Fix the \d+ errors? first\.$/)).toBeVisible();

  // Undo it and change the TTL instead.
  await page.getByRole('tab', { name: 'Form' }).click();
  await port.fill(before);
  await ttl.fill('12');
  await expect(save).toBeEnabled();
  await save.click();
  // Shown on the page and said in the polite live region.
  await expect(page.getByRole('main').getByText('Saved as revision 2', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Revision').locator('option', { hasText: /^Revision 2 · / })).toHaveCount(1);
});
