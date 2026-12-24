import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ProjectDetailPage from '../src/app/o/[orgSlug]/projects/[projectId]/page';
import { resetNavigation, router, setLocation, setParams } from './navigation-mock';
import {
  ANALYSIS_ID,
  FIXTURE_LABEL,
  OPERATION_ID,
  PROJECT_ID,
  base,
  makeAnalysis,
  makeEnvironment,
  makeOperation,
  makeProject,
  makeRepository,
  makeSpec,
  page,
  uuid,
} from './projects-fixtures';
import { renderAs } from './settings-fixtures';
import { errorBody, makeMeta } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

beforeEach(() => {
  resetNavigation();
  setParams({ projectId: PROJECT_ID });
});

const openTab = (tab: string) => {
  setLocation(`/o/acme/projects/${PROJECT_ID}`, `?tab=${tab}`);
};

function routes(over: Record<string, unknown> = {}) {
  return {
    [`GET ${base}/projects/${PROJECT_ID}`]: { body: makeProject() },
    [`GET ${base}/repositories/${uuid(101)}`]: { body: makeRepository() },
    [`GET ${base}/analyses/${ANALYSIS_ID}`]: { body: makeAnalysis() },
    [`GET ${base}/projects/${PROJECT_ID}/specs`]: { body: page([makeSpec(1)]) },
    'GET /v1/meta': { body: makeMeta() },
    [`GET ${base}/environments`]: {
      body: page([makeEnvironment(1), makeEnvironment(2, { status: 'needs_intervention' })]),
    },
    ...over,
  } as never;
}

describe('S-07 project detail', () => {
  it('opens on Overview with the repository, its honest connection label and the trust chip', async () => {
    renderAs('developer', <ProjectDetailPage />, routes());
    expect(await screen.findByRole('heading', { name: 'Notes' })).toBeTruthy();
    expect(await screen.findByText('fixtures/demo-notes')).toBeTruthy();
    expect(screen.getByText(FIXTURE_LABEL)).toBeTruthy();
    expect(screen.getByText('Trusted for builds')).toBeTruthy();
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual([
      'Overview',
      'Analysis',
      'Specs',
      'Environments',
    ]);
    expect(screen.getByRole('tab', { name: 'Overview' }).getAttribute('aria-selected')).toBe('true');
  });

  it('says "Not trusted for builds" for an untrusted repository', async () => {
    renderAs(
      'developer',
      <ProjectDetailPage />,
      routes({
        [`GET ${base}/repositories/${uuid(101)}`]: { body: makeRepository({ trustedForBuild: false }) },
      }),
    );
    expect(await screen.findByText('Not trusted for builds')).toBeTruthy();
  });

  it('keeps the tab in the URL: a tab click replaces the URL, an unknown tab falls back to Overview', async () => {
    setLocation(`/o/acme/projects/${PROJECT_ID}`, '?tab=nonsense');
    renderAs('developer', <ProjectDetailPage />, routes());
    await screen.findByRole('heading', { name: 'Notes' });
    expect(screen.getByRole('tab', { name: 'Overview' }).getAttribute('aria-selected')).toBe('true');
    await userEvent.click(screen.getByRole('tab', { name: 'Specs' }));
    expect(router.replace).toHaveBeenCalledWith(`/o/acme/projects/${PROJECT_ID}?tab=specs`);
  });

  it('shows 404 as the not-found state', async () => {
    renderAs(
      'developer',
      <ProjectDetailPage />,
      routes({
        [`GET ${base}/projects/${PROJECT_ID}`]: {
          status: 404,
          body: errorBody('NOT_FOUND', 'Project not found.'),
        },
      }),
    );
    expect(await screen.findByText('Not found')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  describe('Analysis tab', () => {
    beforeEach(() => {
      openTab('analysis');
    });

    it('shows the graph, the components with confidence chips, findings and suggestions', async () => {
      renderAs('developer', <ProjectDetailPage />, routes());
      expect(await screen.findByRole('table', { name: 'Detected components' })).toBeTruthy();
      expect(screen.getByRole('region', { name: 'Analysis graph' })).toBeTruthy();
      expect(
        screen.getByRole('table', { name: 'Dependencies between components in the analysis graph' }),
      ).toBeTruthy();
      const components = screen.getByRole('table', { name: 'Detected components' });
      expect(within(components).getByText('Low confidence')).toBeTruthy();
      expect(screen.getByText('JWT_SECRET needs a value.')).toBeTruthy();
      expect(screen.getByText(/Add a cloudforge.yaml manifest to remove guesses/)).toBeTruthy();
      expect(screen.getByText('1fb377d')).toBeTruthy();
    });

    it('offers Re-analyze and Edit overrides to a developer', async () => {
      renderAs('developer', <ProjectDetailPage />, routes());
      expect(await screen.findByRole('button', { name: 'Re-analyze' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Edit overrides' })).toBeTruthy();
    });

    it('gives a viewer neither button, with the reason in text', async () => {
      renderAs('viewer', <ProjectDetailPage />, routes());
      await screen.findByRole('table', { name: 'Detected components' });
      expect(screen.queryByRole('button', { name: 'Re-analyze' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Edit overrides' })).toBeNull();
      expect(screen.getByText('Running an analysis needs the analyses.create permission.')).toBeTruthy();
      expect(screen.getByText('Editing overrides needs the projects.write permission.')).toBeTruthy();
    });

    it('shows "Requested" for a new analysis (never success) and locks the button', async () => {
      const { calls } = renderAs(
        'developer',
        <ProjectDetailPage />,
        routes({
          [`POST ${base}/projects/${PROJECT_ID}/analyses`]: {
            status: 202,
            body: {
              analysis: makeAnalysis({ status: 'queued', result: null }),
              operation: makeOperation({ status: 'queued', startedAt: null }),
            },
          },
          [`GET ${base}/operations/${OPERATION_ID}`]: {
            body: makeOperation({ status: 'queued', startedAt: null }),
          },
        }),
      );
      await userEvent.click(await screen.findByRole('button', { name: 'Re-analyze' }));
      expect(await screen.findByText('Analysis requested.')).toBeTruthy();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Re-analyze' }).disabled).toBe(true);
      expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    });

    it('shows the guidance for an unsupported layout, with its findings', async () => {
      const unsupported = makeAnalysis({
        status: 'unsupported',
        result: {
          ...(makeAnalysis().result as NonNullable<ReturnType<typeof makeAnalysis>['result']>),
          status: 'unsupported',
          layout: 'none',
          components: [],
          edges: [],
          findings: [{ code: 'NO_LAYOUT', severity: 'warning', message: 'No supported layout was found.' }],
        },
      });
      renderAs(
        'developer',
        <ProjectDetailPage />,
        routes({
          [`GET ${base}/analyses/${ANALYSIS_ID}`]: { body: unsupported },
        }),
      );
      expect(await screen.findByText('This repository layout is not supported yet')).toBeTruthy();
      expect(screen.getByText(/Add a cloudforge.yaml manifest to describe the components/)).toBeTruthy();
      expect(screen.getByText('No supported layout was found.')).toBeTruthy();
      expect(screen.queryByRole('region', { name: 'Analysis graph' })).toBeNull();
    });

    it('shows the error code and a link for a failed analysis', async () => {
      renderAs(
        'developer',
        <ProjectDetailPage />,
        routes({
          [`GET ${base}/projects/${PROJECT_ID}`]: {
            body: makeProject({ latestAnalysis: { id: ANALYSIS_ID, status: 'failed', completedAt: null } }),
          },
          [`GET ${base}/analyses/${ANALYSIS_ID}`]: {
            body: makeAnalysis({ status: 'failed', result: null, errorCode: 'SOURCE_FETCH_FAILED' }),
          },
        }),
      );
      expect(await screen.findByText('SOURCE_FETCH_FAILED')).toBeTruthy();
      expect(screen.getByRole('link', { name: 'View the operation' }).getAttribute('href')).toBe(
        `/o/acme/operations/${OPERATION_ID}`,
      );
    });

    it('shows an empty state before the first analysis', async () => {
      renderAs(
        'developer',
        <ProjectDetailPage />,
        routes({
          [`GET ${base}/projects/${PROJECT_ID}`]: { body: makeProject({ latestAnalysis: null }) },
        }),
      );
      expect(await screen.findByText('No analysis yet')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Run analysis' })).toBeTruthy();
    });

    it('opens the overrides drawer', async () => {
      renderAs(
        'developer',
        <ProjectDetailPage />,
        routes({
          [`GET ${base}/projects/${PROJECT_ID}/component-overrides`]: {
            body: {
              version: 0,
              overrides: { components: {}, edges: { add: [], remove: [] } },
              updatedAt: null,
            },
          },
        }),
      );
      await userEvent.click(await screen.findByRole('button', { name: 'Edit overrides' }));
      expect(await screen.findByRole('dialog', { name: 'Edit component overrides' })).toBeTruthy();
    });
  });

  describe('Specs tab', () => {
    beforeEach(() => {
      openTab('specs');
    });

    it('lists specs as links to the spec editor with their latest revision', async () => {
      renderAs('developer', <ProjectDetailPage />, routes());
      const name = await screen.findByText('notes-spec-1');
      expect(name.closest('a')?.getAttribute('href')).toBe(
        `/o/acme/projects/${PROJECT_ID}/specs/${makeSpec(1).id}`,
      );
      expect(screen.getByRole('table', { name: 'Specs of this project' })).toBeTruthy();
    });

    it('creates a spec from the analysis and shows it', async () => {
      let created = false;
      const { calls } = renderAs(
        'developer',
        <ProjectDetailPage />,
        routes({
          [`GET ${base}/projects/${PROJECT_ID}/specs`]: () => ({
            body: page(created ? [makeSpec(1), makeSpec(2, { name: 'notes-spec' })] : [makeSpec(1)]),
          }),
          [`POST ${base}/projects/${PROJECT_ID}/specs`]: () => {
            created = true;
            return {
              status: 201,
              body: {
                spec: makeSpec(2, { name: 'notes-spec' }),
                revision: {
                  id: uuid(500),
                  specId: uuid(402),
                  revision: 1,
                  source: 'analysis',
                  contentYaml: 'x',
                  specDigest: 'd',
                  warnings: [],
                  createdBy: { kind: 'user', id: uuid(1), displayName: 'Alice' },
                  createdAt: '2027-01-05T10:00:00.000Z',
                },
              },
            };
          },
        }),
      );
      await userEvent.click(await screen.findByRole('button', { name: 'From analysis' }));
      const dialog = await screen.findByRole('dialog', { name: 'New spec from analysis' });
      const input = within(dialog).getByLabelText<HTMLInputElement>('Spec name');
      expect(input.value).toBe('notes-spec');
      await userEvent.click(within(dialog).getByRole('button', { name: 'Create spec' }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).toBeNull();
      });
      const post = calls.find((c) => c.method === 'POST');
      expect(post?.body).toEqual({ name: 'notes-spec', fromAnalysisId: ANALYSIS_ID });
      expect(await screen.findAllByText('notes-spec')).not.toHaveLength(0);
    });

    it('validates the spec name with a linked message and sends nothing', async () => {
      const { calls } = renderAs('developer', <ProjectDetailPage />, routes());
      await userEvent.click(await screen.findByRole('button', { name: 'From analysis' }));
      const dialog = await screen.findByRole('dialog');
      const input = within(dialog).getByLabelText('Spec name');
      await userEvent.clear(input);
      await userEvent.type(input, 'Bad Name!');
      await userEvent.click(within(dialog).getByRole('button', { name: 'Create spec' }));
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(document.getElementById(input.getAttribute('aria-describedby') ?? '')?.textContent).toContain(
        'Lowercase letters',
      );
      expect(calls.some((c) => c.method === 'POST')).toBe(false);
    });

    it('renders Blank disabled with its reason, and "Ask AI Architect" as a link to S-10', async () => {
      renderAs('developer', <ProjectDetailPage />, routes());
      const blank = await screen.findByRole('button', { name: 'Blank' });
      expect((blank as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByText('Available with the spec editor')).toBeTruthy();
      const architect = await screen.findByRole('link', { name: 'Ask AI Architect' });
      expect(architect.getAttribute('href')).toBe(`/o/acme/projects/${PROJECT_ID}/architect`);
    });

    it('keeps "Ask AI Architect" disabled with a reason when the deployment has AI disabled', async () => {
      const meta = makeMeta();
      renderAs(
        'developer',
        <ProjectDetailPage />,
        routes({
          'GET /v1/meta': { body: { ...meta, features: { ...meta.features, aiProvider: 'disabled' } } },
        }),
      );
      await screen.findByRole('button', { name: 'Blank' });
      const architect = await screen.findByRole('button', { name: 'Ask AI Architect' });
      expect((architect as HTMLButtonElement).disabled).toBe(true);
      expect(await screen.findByText('AI is disabled for this deployment.')).toBeTruthy();
    });

    it('hides "Ask AI Architect" from a viewer', async () => {
      renderAs('viewer', <ProjectDetailPage />, routes());
      await screen.findByRole('heading', { name: 'Notes' });
      expect(screen.queryByText('Ask AI Architect')).toBeNull();
    });

    it('disables "From analysis" until an analysis has succeeded', async () => {
      renderAs(
        'developer',
        <ProjectDetailPage />,
        routes({
          [`GET ${base}/projects/${PROJECT_ID}`]: { body: makeProject({ latestAnalysis: null }) },
        }),
      );
      const button = await screen.findByRole('button', { name: 'From analysis' });
      expect((button as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByText('Needs a finished analysis.')).toBeTruthy();
    });

    it('gives a viewer the list and a reason instead of the create buttons', async () => {
      renderAs('viewer', <ProjectDetailPage />, routes());
      await screen.findByText('notes-spec-1');
      expect(screen.queryByRole('button', { name: 'From analysis' })).toBeNull();
      expect(screen.getByText('Creating specs needs the specs.write permission.')).toBeTruthy();
    });

    it('shows an empty state when there are no specs', async () => {
      renderAs(
        'developer',
        <ProjectDetailPage />,
        routes({ [`GET ${base}/projects/${PROJECT_ID}/specs`]: { body: page([]) } }),
      );
      expect(await screen.findByText('No specs yet')).toBeTruthy();
    });
  });

  describe('Environments tab', () => {
    beforeEach(() => {
      openTab('environments');
    });

    it('lists the environments of the project with a status badge and expiry, without links', async () => {
      const { calls } = renderAs('developer', <ProjectDetailPage />, routes());
      const table = await screen.findByRole('table', { name: 'Environments of this project' });
      expect(within(table).getByText('env-1')).toBeTruthy();
      expect(within(table).getByText('Ready')).toBeTruthy();
      expect(within(table).getByText('Needs intervention')).toBeTruthy();
      expect(within(table).queryAllByRole('link')).toHaveLength(0);
      const call = calls.find((c) => c.path === `${base}/environments`);
      expect(new URL(`http://x${call?.search ?? ''}`).searchParams.get('projectId')).toBe(PROJECT_ID);
    });

    it('shows an empty state and an error state', async () => {
      const empty = renderAs(
        'developer',
        <ProjectDetailPage />,
        routes({ [`GET ${base}/environments`]: { body: page([]) } }),
      );
      expect(await screen.findByText('No environments yet')).toBeTruthy();
      empty.unmount();
      renderAs(
        'developer',
        <ProjectDetailPage />,
        routes({ [`GET ${base}/environments`]: { status: 500, body: errorBody('INTERNAL') } }),
      );
      expect(await screen.findByText('Server error')).toBeTruthy();
    });
  });
});
