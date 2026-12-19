import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ProjectsPage from '../src/app/o/[orgSlug]/projects/page';
import { resetNavigation } from './navigation-mock';
import { FIXTURE_LABEL, base, makeProject, makeRepository, page, uuid } from './projects-fixtures';
import { renderAs } from './settings-fixtures';
import { REQUEST_ID, deferred, errorBody } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

beforeEach(() => {
  resetNavigation();
});

const okRoutes = (
  projects = [makeProject()],
  repos = [makeRepository()],
  nextCursor: string | null = null,
) => ({
  [`GET ${base}/projects`]: { body: page(projects, nextCursor) },
  [`GET ${base}/repositories`]: { body: page(repos) },
});

describe('S-05 projects', () => {
  it('lists name, repository with its connection label, root path, latest analysis and creation time', async () => {
    renderAs('developer', <ProjectsPage />, okRoutes());
    const table = await screen.findByRole('table', { name: 'Projects' });
    const row = within(table).getByRole('rowheader', { name: 'Notes' }).closest('tr') as HTMLElement;
    expect(within(row).getByRole('link', { name: 'Notes' }).getAttribute('href')).toBe(
      `/o/acme/projects/${uuid(100)}`,
    );
    expect(within(row).getByText('fixtures/demo-notes')).toBeTruthy();
    expect(within(row).getByText(FIXTURE_LABEL)).toBeTruthy();
    expect(within(row).getByText('Succeeded')).toBeTruthy();
    expect(within(row).getByText('.')).toBeTruthy();
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual(['Name', 'Repository', 'Root path', 'Latest analysis', 'Created']);
  });

  it('shows the label the API gives for a GitHub repository, not a fixture label', async () => {
    renderAs(
      'developer',
      <ProjectsPage />,
      okRoutes(
        [makeProject()],
        [makeRepository({ provider: 'github', fullName: 'acme/notes', connectionLabel: 'GitHub' })],
      ),
    );
    expect(await screen.findByText('acme/notes')).toBeTruthy();
    expect(screen.getByText('GitHub')).toBeTruthy();
    expect(screen.queryByText(FIXTURE_LABEL)).toBeNull();
  });

  it('says "Not analyzed yet" and "Unknown repository" instead of guessing', async () => {
    renderAs('developer', <ProjectsPage />, okRoutes([makeProject({ latestAnalysis: null })], []));
    expect(await screen.findByText('Not analyzed yet')).toBeTruthy();
    expect(screen.getByText('Unknown repository')).toBeTruthy();
  });

  it('offers "New project" to those who may write projects, and only to them', async () => {
    renderAs('developer', <ProjectsPage />, okRoutes());
    const link = await screen.findByRole('link', { name: 'New project' });
    expect(link.getAttribute('href')).toBe('/o/acme/projects/new');
  });

  it('hides "New project" from a viewer', async () => {
    renderAs('viewer', <ProjectsPage />, okRoutes());
    await screen.findByRole('table', { name: 'Projects' });
    expect(screen.queryByRole('link', { name: 'New project' })).toBeNull();
  });

  it('shows the empty state with a primary action for a developer, without one for a viewer', async () => {
    const view = renderAs('developer', <ProjectsPage />, okRoutes([]));
    expect(await screen.findByText('No projects yet')).toBeTruthy();
    expect(screen.getAllByRole('link', { name: 'New project' })).toHaveLength(2);
    view.unmount();
    renderAs('viewer', <ProjectsPage />, okRoutes([]));
    expect(await screen.findByText('No projects yet')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'New project' })).toBeNull();
  });

  it('shows a loading skeleton while the list is read', async () => {
    const held = deferred<{ body: unknown }>();
    renderAs('developer', <ProjectsPage />, {
      [`GET ${base}/projects`]: () => held.promise,
      [`GET ${base}/repositories`]: { body: page([]) },
    });
    expect(await screen.findByText('Loading…')).toBeTruthy();
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
    held.resolve({ body: page([makeProject()]) });
    expect(await screen.findByRole('table', { name: 'Projects' })).toBeTruthy();
  });

  it('shows an error state with Retry and the request ID for a 500', async () => {
    let calls = 0;
    renderAs('developer', <ProjectsPage />, {
      [`GET ${base}/projects`]: () => {
        calls += 1;
        return calls === 1 ? { status: 500, body: errorBody('INTERNAL') } : { body: page([makeProject()]) };
      },
      [`GET ${base}/repositories`]: { body: page([makeRepository()]) },
    });
    expect(await screen.findByText('Server error')).toBeTruthy();
    expect(screen.getByText(REQUEST_ID)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('table', { name: 'Projects' })).toBeTruthy();
  });

  it('shows "Access denied" without a retry when the API answers 403', async () => {
    renderAs('developer', <ProjectsPage />, {
      [`GET ${base}/projects`]: { status: 403, body: errorBody('FORBIDDEN') },
      [`GET ${base}/repositories`]: { body: page([]) },
    });
    expect(await screen.findByText('Access denied')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('loads the next page on request', async () => {
    const second = makeProject({ id: uuid(110), name: 'Billing' });
    let cursor: string | null = null;
    renderAs('developer', <ProjectsPage />, {
      [`GET ${base}/projects`]: (call) => {
        cursor = new URL(`http://x${call.search}`).searchParams.get('cursor');
        return { body: cursor === null ? page([makeProject()], 'next-1') : page([second]) };
      },
      [`GET ${base}/repositories`]: { body: page([makeRepository()]) },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('Billing')).toBeTruthy();
    expect(cursor).toBe('next-1');
    expect(screen.getByText('Notes')).toBeTruthy();
  });
});
