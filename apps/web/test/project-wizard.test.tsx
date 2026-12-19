import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import NewProjectPage from '../src/app/o/[orgSlug]/projects/new/page';
import { navigateToExternal } from '../src/lib/navigate';
import { resetNavigation, router } from './navigation-mock';
import {
  ANALYSIS_ID,
  FIXTURE_LABEL,
  OPERATION_ID,
  PROJECT_ID,
  base,
  makeAnalysis,
  makeOperation,
  makeProject,
  makeRepository,
  page,
  uuid,
} from './projects-fixtures';
import { renderAs } from './settings-fixtures';
import { deferred, errorBody } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));
vi.mock('../src/lib/navigate', () => ({ navigateToExternal: vi.fn(() => true) }));

beforeEach(() => {
  resetNavigation();
  vi.mocked(navigateToExternal).mockReset();
  vi.mocked(navigateToExternal).mockReturnValue(true);
});

const FIXTURES = [{ name: 'demo-notes', description: 'A notes app with an API and a database.' }];
const FIXTURE_TEXT =
  'Fixtures are sample repositories bundled with CloudForge. They are not connected to GitHub.';

function routes(over: Record<string, unknown> = {}) {
  return {
    'GET /v1/github/app': { body: { enabled: false, appSlug: null } },
    [`GET ${base}/fixtures`]: { body: FIXTURES },
    [`GET ${base}/repositories`]: { body: page([makeRepository()]) },
    [`POST ${base}/projects`]: { status: 201, body: makeProject({ latestAnalysis: null }) },
    [`POST ${base}/projects/${PROJECT_ID}/analyses`]: {
      status: 202,
      body: { analysis: makeAnalysis({ status: 'queued', result: null }), operation: makeOperation() },
    },
    [`GET ${base}/operations/${OPERATION_ID}`]: {
      body: makeOperation({ status: 'succeeded', finishedAt: '2027-01-05T10:23:00.000Z' }),
    },
    ...over,
  } as never;
}

const currentStep = () => document.querySelector('[aria-current="step"]')?.textContent ?? '';

async function chooseFixture() {
  await userEvent.click(await screen.findByRole('radio', { name: /demo-notes/ }));
  await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
}

describe('S-06 wizard', () => {
  it('walks a fixture through source, project and analysis, then opens the Analysis tab', async () => {
    const { calls } = renderAs('admin', <NewProjectPage />, routes());
    expect(await screen.findByText(FIXTURE_TEXT)).toBeTruthy();
    expect(currentStep()).toContain('Source');

    await chooseFixture();
    expect(await screen.findByLabelText('Name')).toBeTruthy();
    expect(currentStep()).toContain('Project');
    // The repository already exists, so it is reused and not connected twice.
    expect(calls.some((c) => c.method === 'POST' && c.path === `${base}/repositories`)).toBe(false);
    expect(screen.getByText(FIXTURE_LABEL)).toBeTruthy();

    await userEvent.type(screen.getByLabelText('Name'), 'Notes');
    await userEvent.click(screen.getByRole('button', { name: 'Create project' }));
    expect(await screen.findByRole('button', { name: 'Run analysis' })).toBeTruthy();
    expect(currentStep()).toContain('Analyze');
    const created = calls.find((c) => c.method === 'POST' && c.path === `${base}/projects`);
    expect(created?.body).toEqual({ repositoryId: uuid(101), name: 'Notes', rootPath: '.' });

    await userEvent.click(screen.getByRole('button', { name: 'Run analysis' }));
    await waitFor(() => {
      expect(router.push).toHaveBeenCalledWith(`/o/acme/projects/${PROJECT_ID}?tab=analysis`);
    });
    expect(calls.some((c) => c.method === 'GET' && c.path === `${base}/operations/${OPERATION_ID}`)).toBe(
      true,
    );
  });

  it('connects the fixture first when it is not connected yet (owner)', async () => {
    const { calls } = renderAs(
      'owner',
      <NewProjectPage />,
      routes({
        [`GET ${base}/repositories`]: { body: page([]) },
        [`POST ${base}/repositories`]: { status: 201, body: makeRepository() },
      }),
    );
    await chooseFixture();
    expect(await screen.findByLabelText('Name')).toBeTruthy();
    const connect = calls.find((c) => c.method === 'POST' && c.path === `${base}/repositories`);
    expect(connect?.body).toEqual({ provider: 'local_fixture', fixtureName: 'demo-notes' });
  });

  it('hides the GitHub tab when the GitHub App is not enabled', async () => {
    renderAs('admin', <NewProjectPage />, routes());
    await screen.findByText(FIXTURE_TEXT);
    expect(screen.queryByRole('tab', { name: 'GitHub' })).toBeNull();
    expect(screen.getByRole('tab', { name: 'Local fixture' })).toBeTruthy();
  });

  it('shows the GitHub tab first when enabled, and lists installations and repositories', async () => {
    renderAs(
      'admin',
      <NewProjectPage />,
      routes({
        'GET /v1/github/app': { body: { enabled: true, appSlug: 'cloudforge' } },
        [`GET ${base}/github/installations`]: {
          body: [
            {
              id: uuid(600),
              installationId: 42,
              accountLogin: 'acme-inc',
              accountType: 'Organization',
              repositorySelection: 'all',
              suspendedAt: null,
            },
          ],
        },
        [`GET ${base}/github/installations/${uuid(600)}/repositories`]: {
          body: page([
            {
              providerRepoId: '7',
              fullName: 'acme-inc/notes',
              private: true,
              defaultBranch: 'main',
              alreadyConnected: false,
            },
          ]),
        },
      }),
    );
    await screen.findByRole('tab', { name: 'GitHub' });
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['GitHub', 'Local fixture']);
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    await userEvent.selectOptions(await screen.findByLabelText('Installation'), uuid(600));
    expect(await screen.findByRole('radio', { name: /acme-inc\/notes/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Install GitHub App' })).toBeTruthy();
  });

  it('opens the install link only when it is an https URL', async () => {
    const withLink = (installUrl: string) =>
      routes({
        'GET /v1/github/app': { body: { enabled: true, appSlug: 'cloudforge' } },
        [`GET ${base}/github/installations`]: { body: [] },
        [`POST ${base}/github/install-links`]: { status: 201, body: { installUrl } },
      });
    const good = renderAs(
      'admin',
      <NewProjectPage />,
      withLink('https://github.com/apps/cloudforge/installations/new'),
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Install GitHub App' }));
    await waitFor(() => {
      expect(navigateToExternal).toHaveBeenCalledWith('https://github.com/apps/cloudforge/installations/new');
    });
    expect(screen.queryByText('The install link was refused')).toBeNull();
    good.unmount();

    vi.mocked(navigateToExternal).mockReturnValue(false);
    renderAs('admin', <NewProjectPage />, withLink('javascript:alert(1)'));
    await userEvent.click(await screen.findByRole('button', { name: 'Install GitHub App' }));
    expect(await screen.findByText('The install link was refused')).toBeTruthy();
  });

  it('can be driven with the keyboard from the first radio to the next step', async () => {
    renderAs('admin', <NewProjectPage />, routes());
    const radio = await screen.findByRole('radio', { name: /demo-notes/ });
    radio.focus();
    await userEvent.keyboard(' ');
    expect((radio as HTMLInputElement).checked).toBe(true);
    await userEvent.keyboard('{Tab}');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Continue' }));
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByLabelText('Name')).toBeTruthy();
  });

  it('keeps the stepper accessible: one current step, finished steps announced in text', async () => {
    renderAs('admin', <NewProjectPage />, routes());
    await chooseFixture();
    await screen.findByLabelText('Name');
    const steps = within(screen.getByRole('list', { name: 'Steps' })).getAllByRole('listitem');
    expect(steps.map((s) => s.getAttribute('aria-current'))).toEqual([null, 'step', null]);
    expect(steps[0]?.textContent).toContain('(completed)');
  });

  it('validates the name with a linked message', async () => {
    renderAs('admin', <NewProjectPage />, routes());
    await chooseFixture();
    await userEvent.click(await screen.findByRole('button', { name: 'Create project' }));
    const input = screen.getByLabelText('Name');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    const message = document.getElementById(input.getAttribute('aria-describedby') ?? '');
    expect(message?.textContent).toBe('Enter a name of 1 to 60 characters.');
  });

  it('blocks a double submit while the project is being created', async () => {
    const held = deferred<{ status: number; body: unknown }>();
    const { calls } = renderAs(
      'admin',
      <NewProjectPage />,
      routes({ [`POST ${base}/projects`]: () => held.promise }),
    );
    await chooseFixture();
    await userEvent.type(await screen.findByLabelText('Name'), 'Notes');
    const submit = screen.getByRole('button', { name: 'Create project' });
    await userEvent.click(submit);
    await userEvent.click(screen.getByRole('button', { name: 'Creating…' }));
    await userEvent.keyboard('{Enter}');
    expect(calls.filter((c) => c.method === 'POST' && c.path === `${base}/projects`)).toHaveLength(1);
    held.resolve({ status: 201, body: makeProject({ latestAnalysis: null }) });
    expect(await screen.findByRole('button', { name: 'Run analysis' })).toBeTruthy();
  });

  it('shows a server refusal (409 name taken) inside the form', async () => {
    renderAs(
      'admin',
      <NewProjectPage />,
      routes({
        [`POST ${base}/projects`]: {
          status: 409,
          body: errorBody('CONFLICT', 'A project with this slug exists.'),
        },
      }),
    );
    await chooseFixture();
    await userEvent.type(await screen.findByLabelText('Name'), 'Notes');
    await userEvent.click(screen.getByRole('button', { name: 'Create project' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText('A project with this slug exists.')).toBeTruthy();
    expect(currentStep()).toContain('Project');
  });

  it('shows the error code and a link to the operation when the analysis fails', async () => {
    renderAs(
      'admin',
      <NewProjectPage />,
      routes({
        [`GET ${base}/operations/${OPERATION_ID}`]: {
          body: makeOperation({
            status: 'failed',
            failure: {
              code: 'SOURCE_FETCH_FAILED',
              class: 'retryable',
              message: 'Could not read the repository.',
            },
          }),
        },
      }),
    );
    await chooseFixture();
    await userEvent.type(await screen.findByLabelText('Name'), 'Notes');
    await userEvent.click(screen.getByRole('button', { name: 'Create project' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Run analysis' }));
    expect(await screen.findByText('SOURCE_FETCH_FAILED')).toBeTruthy();
    expect(screen.getByText(/Could not read the repository/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'View the operation' }).getAttribute('href')).toBe(
      `/o/acme/operations/${OPERATION_ID}`,
    );
    expect(screen.getByRole('link', { name: 'View the analysis' }).getAttribute('href')).toBe(
      `/o/acme/projects/${PROJECT_ID}/analyses/${ANALYSIS_ID}`,
    );
    expect(router.push).not.toHaveBeenCalled();
    // Start over allows another run.
    await userEvent.click(screen.getByRole('button', { name: 'Start over' }));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Run analysis' }).disabled).toBe(false);
  });

  describe('a developer (may create projects, may not connect repositories)', () => {
    it('lists the connected repositories with their honest label, and asks for no fixtures', async () => {
      const { calls } = renderAs('developer', <NewProjectPage />, routes());
      expect(await screen.findByRole('radio', { name: /fixtures\/demo-notes/ })).toBeTruthy();
      expect(screen.getByText('Connected repositories')).toBeTruthy();
      expect(screen.getByText(FIXTURE_LABEL)).toBeTruthy();
      expect(screen.queryByRole('tab')).toBeNull();
      expect(screen.queryByText(FIXTURE_TEXT)).toBeNull();
      expect(calls.some((c) => c.path === `${base}/fixtures`)).toBe(false);
    });

    it('walks a connected repository through project and analysis without connecting anything', async () => {
      const { calls } = renderAs('developer', <NewProjectPage />, routes());
      await userEvent.click(await screen.findByRole('radio', { name: /fixtures\/demo-notes/ }));
      await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
      await userEvent.type(await screen.findByLabelText('Name'), 'Notes');
      await userEvent.click(screen.getByRole('button', { name: 'Create project' }));
      await userEvent.click(await screen.findByRole('button', { name: 'Run analysis' }));
      await waitFor(() => {
        expect(router.push).toHaveBeenCalledWith(`/o/acme/projects/${PROJECT_ID}?tab=analysis`);
      });
      expect(calls.some((c) => c.method === 'POST' && c.path === `${base}/repositories`)).toBe(false);
      const created = calls.find((c) => c.method === 'POST' && c.path === `${base}/projects`);
      expect(created?.body).toEqual({ repositoryId: uuid(101), name: 'Notes', rootPath: '.' });
    });

    it('does not list a disconnected repository', async () => {
      renderAs(
        'developer',
        <NewProjectPage />,
        routes({
          [`GET ${base}/repositories`]: {
            body: page([
              makeRepository(),
              makeRepository({
                id: uuid(120),
                fullName: 'fixtures/old',
                disconnectedAt: '2027-01-02T10:00:00.000Z',
              }),
            ]),
          },
        }),
      );
      await screen.findByRole('radio', { name: /fixtures\/demo-notes/ });
      expect(screen.queryByRole('radio', { name: /fixtures\/old/ })).toBeNull();
    });

    it('says so when no repository is connected yet', async () => {
      renderAs('developer', <NewProjectPage />, routes({ [`GET ${base}/repositories`]: { body: page([]) } }));
      expect(await screen.findByText('No repositories are connected yet')).toBeTruthy();
      expect(screen.getByText('Ask an owner or admin to connect a repository.')).toBeTruthy();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Continue' }).disabled).toBe(true);
    });

    it('shows an error state with Retry when the repositories cannot be read', async () => {
      renderAs(
        'developer',
        <NewProjectPage />,
        routes({ [`GET ${base}/repositories`]: { status: 500, body: errorBody('INTERNAL') } }),
      );
      expect(await screen.findByText('Server error')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    });
  });

  it('does not offer the wizard to a viewer', async () => {
    renderAs('viewer', <NewProjectPage />, {});
    expect(await screen.findByText('Access denied')).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Steps' })).toBeNull();
  });
});
