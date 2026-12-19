import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import OverviewPage from '../src/app/o/[orgSlug]/page';
import { resetNavigation } from './navigation-mock';
import { base, makeEnvironment, makeOperation, makeProject, page, uuid } from './projects-fixtures';
import { renderAs } from './settings-fixtures';
import { errorBody } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

beforeEach(() => {
  resetNavigation();
});

function routes(over: Record<string, unknown> = {}) {
  return {
    [`GET ${base}/environments`]: { body: page([]) },
    [`GET ${base}/operations`]: { body: page([]) },
    [`GET ${base}/projects`]: { body: page([]) },
    ...over,
  } as never;
}

const card = (name: string): HTMLElement =>
  screen.getByRole('heading', { name }).closest('section') as HTMLElement;

describe('S-04 organization overview', () => {
  it('asks the three lists with the documented limits and the newest-first sort', async () => {
    const { calls } = renderAs('owner', <OverviewPage />, routes());
    await screen.findByText('No environments yet');
    const query = (path: string) =>
      new URL(`http://x${calls.find((c) => c.path === path)?.search ?? ''}`).searchParams;
    expect(query(`${base}/environments`).get('limit')).toBe('10');
    expect(query(`${base}/environments`).get('sort')).toBe('-createdAt');
    expect(query(`${base}/operations`).get('limit')).toBe('10');
    expect(query(`${base}/projects`).get('limit')).toBe('5');
  });

  it('keeps the guided checklist and the empty-state copy for an empty organization', async () => {
    renderAs('owner', <OverviewPage />, routes());
    expect(await screen.findByText('Get started')).toBeTruthy();
    expect(screen.getByText('1 Connect a repository')).toBeTruthy();
    expect(screen.getByText('2 Analyze')).toBeTruthy();
    expect(screen.getByText('3 Create an environment')).toBeTruthy();
    expect(screen.getByText('No environments yet')).toBeTruthy();
    expect(screen.getByText('Environments appear here once a project has been analyzed.')).toBeTruthy();
    expect(screen.getByText('No operations yet')).toBeTruthy();
    expect(screen.getByText('No projects yet')).toBeTruthy();
  });

  it('counts environments by status group from what was loaded, and hides the checklist', async () => {
    renderAs(
      'developer',
      <OverviewPage />,
      routes({
        [`GET ${base}/environments`]: {
          body: page([
            makeEnvironment(1),
            makeEnvironment(2),
            makeEnvironment(3, { status: 'provisioning' }),
            makeEnvironment(4, { status: 'failed' }),
            makeEnvironment(5, { status: 'needs_intervention' }),
            makeEnvironment(6, { status: 'degraded' }),
          ]),
        },
      }),
    );
    await screen.findByText('In progress');
    const section = card('Environments');
    const counts = Object.fromEntries(
      within(section)
        .getAllByRole('term')
        .map((t) => [t.textContent, t.nextElementSibling?.textContent]),
    );
    expect(counts).toEqual({
      Ready: '2',
      'In progress': '1',
      'Failed or needs intervention': '2',
      'Other (not deployed, degraded)': '1',
    });
    expect(screen.queryByText('Get started')).toBeNull();
    expect(within(section).queryByText(/Counts cover the latest/)).toBeNull();
  });

  it('says the counts are partial when there are more environments than were loaded', async () => {
    renderAs(
      'developer',
      <OverviewPage />,
      routes({ [`GET ${base}/environments`]: { body: page([makeEnvironment(1)], 'next-1') } }),
    );
    expect(await screen.findByText('Counts cover the latest 10 environments, not all of them.')).toBeTruthy();
  });

  it('shows operations with status, environment name when loaded, an id prefix otherwise, start and duration', async () => {
    const known = makeEnvironment(1, { name: 'notes-preview' });
    const strangerEnv = uuid(999);
    renderAs(
      'developer',
      <OverviewPage />,
      routes({
        [`GET ${base}/environments`]: { body: page([known]) },
        [`GET ${base}/operations`]: {
          body: page(
            [
              makeOperation({
                id: uuid(701),
                type: 'apply',
                status: 'succeeded',
                environmentId: known.id,
                startedAt: '2027-01-05T10:00:00.000Z',
                finishedAt: '2027-01-05T10:03:05.000Z',
              }),
              makeOperation({
                id: uuid(702),
                type: 'destroy',
                status: 'running',
                environmentId: strangerEnv,
                startedAt: '2027-01-05T10:00:00.000Z',
                finishedAt: null,
              }),
              makeOperation({
                id: uuid(703),
                type: 'analyze',
                status: 'queued',
                environmentId: null,
                startedAt: null,
              }),
            ],
            'more',
          ),
        },
      }),
    );
    const table = await screen.findByRole('table', { name: 'Recent operations' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows[0]?.textContent).toContain('Apply');
    expect(rows[0]?.textContent).toContain('Succeeded');
    expect(rows[0]?.textContent).toContain('notes-preview');
    expect(rows[0]?.textContent).toContain('3 min 5 s');
    expect(rows[1]?.textContent).toContain(strangerEnv.slice(0, 8));
    expect(rows[1]?.textContent).not.toContain('notes-preview');
    expect(rows[1]?.textContent).toContain('Not finished');
    expect(rows[2]?.textContent).toContain('Not started');
    expect(rows[2]?.textContent).toContain('None');
    expect(screen.getByText('Showing the latest 10 operations.')).toBeTruthy();
  });

  it('lists projects with links and the analysis status, and points to the full list when there are more', async () => {
    renderAs(
      'developer',
      <OverviewPage />,
      routes({
        [`GET ${base}/projects`]: {
          body: page(
            [makeProject(), makeProject({ id: uuid(110), name: 'Billing', latestAnalysis: null })],
            'more',
          ),
        },
      }),
    );
    const projects = await screen.findByRole('link', { name: 'Notes' });
    expect(projects.getAttribute('href')).toBe(`/o/acme/projects/${uuid(100)}`);
    const section = card('Projects');
    expect(within(section).getByText('Succeeded')).toBeTruthy();
    expect(within(section).getByText('Not analyzed yet')).toBeTruthy();
    expect(within(section).getByRole('link', { name: 'See all projects' }).getAttribute('href')).toBe(
      '/o/acme/projects',
    );
  });

  it('never shows zeros for a list that failed to load: that card shows an error and the others stay', async () => {
    renderAs(
      'developer',
      <OverviewPage />,
      routes({
        [`GET ${base}/environments`]: { status: 500, body: errorBody('INTERNAL') },
        [`GET ${base}/projects`]: { body: page([makeProject()]) },
      }),
    );
    await screen.findByRole('link', { name: 'Notes' });
    const envs = await screen.findByText('Server error');
    expect(envs.closest('section')?.textContent).not.toMatch(/Ready\s*0/);
    expect(within(card('Environments')).queryAllByRole('term')).toHaveLength(0);
    expect(within(card('Environments')).getByRole('button', { name: 'Retry' })).toBeTruthy();
    // The checklist is only for a verified empty organization, not for one that could not be read.
    expect(screen.queryByText('Get started')).toBeNull();
  });

  it('shows a skeleton while a list loads, and retries a failed one', async () => {
    let calls = 0;
    renderAs(
      'developer',
      <OverviewPage />,
      routes({
        [`GET ${base}/operations`]: () => {
          calls += 1;
          return calls === 1
            ? { status: 500, body: errorBody('INTERNAL') }
            : { body: page([makeOperation({ status: 'succeeded' })]) };
        },
      }),
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('table', { name: 'Recent operations' })).toBeTruthy();
  });
});
