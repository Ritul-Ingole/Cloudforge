import { expect, test } from '@playwright/test';
import { apiAs, expectStatus, unique } from '../helpers/api.js';
import type { Api } from '../helpers/api.js';
import { expectNoSeriousViolations } from '../helpers/axe.js';
import { notesProject, specYaml, until } from '../helpers/lifecycle.js';
import { signIn } from '../helpers/ui.js';

// E2E-09: the AI Architect with the mock provider. The prompt gives a `valid` proposal, "Open in editor" adds a
// revision to the chosen base spec, and the revision's source is `ai_proposal`. The result state of S-10 also
// passes axe in the light and the dark theme.

const PROMPT = 'web frontend and api with postgres, expire in 4 hours';

type Proposal = { id: string; status: string; specYaml: string | null };

async function latestAnalysisId(alice: Api, projectId: string): Promise<string> {
  const current = (await alice.get(`{org}/projects/${projectId}`)).body as {
    latestAnalysis: { id: string; status: string } | null;
  };
  if (current.latestAnalysis?.status === 'succeeded') return current.latestAnalysis.id;
  const run = await alice.send('POST', `{org}/projects/${projectId}/analyses`, {});
  expectStatus(run, 202, 'create analysis for S-10');
  const analysisId = (run.body as { analysis: { id: string } }).analysis.id;
  await until(
    async () => ((await alice.get(`{org}/analyses/${analysisId}`)).body as { status: string }).status,
    (s: string) => s === 'succeeded',
    'the analysis for S-10',
  );
  return analysisId;
}

test('E2E-09 the AI Architect proposes a valid spec that opens in the editor', async ({ page }) => {
  const alice = await apiAs('alice');
  const project = await notesProject(alice);
  const specName = unique('ai-base');
  const created = await alice.send('POST', `{org}/projects/${project.id}/specs`, {
    name: specName,
    contentYaml: specYaml(specName, 'sim'),
  });
  expectStatus(created, 201, 'create the base spec');
  const specId = (created.body as { spec: { id: string } }).spec.id;

  await signIn(page, 'alice');
  await page.goto(`/o/acme/projects/${project.id}?tab=specs`);
  await page.getByRole('link', { name: 'Ask AI Architect' }).click();
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+\/architect$/);
  await expect(page.getByRole('heading', { level: 1, name: 'AI Architect' })).toBeVisible();
  await expect(
    page.getByText(
      'AI proposals are drafts. Nothing is deployed until you save a spec, create a plan and approve it.',
    ),
  ).toBeVisible();
  await expect(page.getByText(/^\d+ of \d+ requests this hour$/)).toBeVisible();

  await page.getByLabel('Describe the environment').fill(PROMPT);
  await page.getByLabel('Base spec').selectOption({ label: specName });
  await expect(page.getByLabel('Revision')).toBeVisible();
  await page.getByRole('button', { name: 'Generate proposal' }).click();

  // The proposal is kept in the URL, so a reload shows it again.
  await expect(page).toHaveURL(/\/architect\?proposal=[0-9a-f-]+&analysis=[0-9a-f-]+$/);
  await expect(page.getByRole('heading', { name: 'Proposal', exact: true })).toBeVisible();
  await expect(page.getByText('Valid', { exact: true })).toBeVisible();
  const yaml = page.getByRole('region', { name: 'Proposed spec YAML' });
  await expect(yaml).toContainText('type: postgres');
  await expect(yaml).toContainText('hours: 4');

  await page.reload();
  await expect(page.getByText('Valid', { exact: true })).toBeVisible();
  await page.getByLabel('Base spec').selectOption({ label: specName });

  await page.getByRole('button', { name: 'Open in editor' }).click();
  await expect(page).toHaveURL(new RegExp(`/specs/${specId}$`));
  await expect(page.getByRole('heading', { level: 1, name: new RegExp(specName) })).toBeVisible();

  // The new revision is on top of the base revision and came from the proposal.
  const revisions = await alice.get(`{org}/specs/${specId}/revisions`);
  const items = (revisions.body as { items: { revision: number; source: string }[] }).items;
  expect(items.map((r) => [r.revision, r.source])).toEqual([
    [2, 'ai_proposal'],
    [1, 'manual'],
  ]);
  await alice.dispose();
});

for (const theme of ['light', 'dark'] as const) {
  test(`E2E-09 the S-10 result state has no serious axe violations (${theme})`, async ({ page }) => {
    const alice = await apiAs('alice');
    const project = await notesProject(alice);
    const analysisId = await latestAnalysisId(alice, project.id);
    const made = await alice.send('POST', '{org}/ai/architect-proposals', {
      projectId: project.id,
      prompt: PROMPT,
      analysisId,
    });
    expectStatus(made, 201, 'create the proposal for axe');
    const proposal = made.body as Proposal;
    expect(proposal.status).toBe('valid');
    await alice.dispose();

    await page.addInitScript((value) => {
      window.localStorage.setItem('theme', value);
    }, theme);
    await signIn(page, 'alice');
    await page.goto(
      `/o/acme/projects/${project.id}/architect?proposal=${proposal.id}&analysis=${analysisId}`,
    );
    await expect(page.getByRole('heading', { name: 'Proposal', exact: true })).toBeVisible();
    await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b).*$/);
    await expectNoSeriousViolations(page, `S-10 result (${theme})`);
  });
}
