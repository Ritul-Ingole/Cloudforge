import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import EnvironmentsPage from '../src/app/o/[orgSlug]/environments/page';
import { resetNavigation, router, setLocation } from './navigation-mock';
import { PROJECT_ID, base, makeEnvironment, makeProject, page } from './projects-fixtures';
import { makeTarget, renderAs } from './settings-fixtures';
import { errorBody } from './test-utils';
import type { Call } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

beforeEach(() => {
  resetNavigation();
  setLocation('/o/acme/environments');
});

const sim = makeTarget(1, 'sim', 'simulated');
const aws = makeTarget(2, 'prod-aws', 'aws');

function routes(over: Record<string, unknown> = {}) {
  return {
    [`GET ${base}/environments`]: {
      body: page([
        makeEnvironment(1, { name: 'alpha', cost: { status: 'exact', hourlyUsd: '0' } }),
        makeEnvironment(2, {
          name: 'beta',
          status: 'degraded',
          target: { id: aws.id, name: 'prod-aws', kind: 'aws' },
          ref: { type: 'pull_request', name: '42', pullRequestNumber: 42 },
          cost: { status: 'provisional', hourlyUsd: '0.04' },
        }),
        makeEnvironment(3, {
          name: 'gamma',
          cost: null,
          ref: { type: 'commit', name: '1fb377d280dec0f1e5c20fb789c12a64e1706913', pullRequestNumber: null },
        }),
        makeEnvironment(4, { name: 'delta', cost: { status: 'partial', hourlyUsd: null } }),
      ]),
    },
    [`GET ${base}/projects`]: { body: page([makeProject()]) },
    [`GET ${base}/targets`]: { body: [sim, aws] },
    ...over,
  } as never;
}

const rowOf = (name: string) => screen.getByRole('link', { name }).closest('tr') as HTMLElement;

describe('S-11 environments table', () => {
  it('shows the columns of SCREENS S-11 with an honest cost for every row', async () => {
    renderAs('developer', <EnvironmentsPage />, routes());
    await screen.findByRole('link', { name: 'alpha' });
    expect(
      within(screen.getByRole('table', { name: 'Environments' }))
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual(['Name', 'Status', 'Project', 'Target', 'Ref', 'Expires', 'Cost', 'Updated']);
    const alpha = rowOf('alpha');
    expect(alpha.textContent).toContain('Ready');
    expect(alpha.textContent).toContain('Notes');
    expect(alpha.textContent).toContain('sim(Simulated)');
    expect(alpha.textContent).toContain('main');
    expect(alpha.textContent).toContain('$0.00 (local)');
    const beta = rowOf('beta');
    expect(beta.textContent).toContain('Degraded');
    expect(beta.textContent).toContain('prod-aws(AWS)');
    expect(beta.textContent).toContain('PR #42');
    expect(beta.textContent).toContain('≈ $0.04/h · provisional');
    expect(rowOf('gamma').textContent).toContain('1fb377d');
    expect(within(rowOf('gamma')).getAllByRole('cell')[5]?.textContent).toBe('—');
    expect(rowOf('delta').textContent).toContain('Unknown');
    expect(rowOf('delta').textContent).not.toContain('$0');
  });

  it('links a row to the environment detail page', async () => {
    renderAs('developer', <EnvironmentsPage />, routes());
    const link = await screen.findByRole('link', { name: 'alpha' });
    expect(link.getAttribute('href')).toBe(`/o/acme/environments/${makeEnvironment(1).id}`);
  });

  it('offers "New environment" to those who can create one', async () => {
    const view = renderAs('developer', <EnvironmentsPage />, routes());
    expect((await screen.findByRole('link', { name: 'New environment' })).getAttribute('href')).toBe(
      '/o/acme/environments/new',
    );
    view.unmount();
    renderAs('viewer', <EnvironmentsPage />, routes());
    await screen.findByRole('link', { name: 'alpha' });
    expect(screen.queryByRole('link', { name: 'New environment' })).toBeNull();
  });

  it('shows the empty state, the filtered empty state, errors with retry, and loads more', async () => {
    const empty = renderAs(
      'developer',
      <EnvironmentsPage />,
      routes({ [`GET ${base}/environments`]: { body: page([]) } }),
    );
    expect(await screen.findByText('No environments yet')).toBeTruthy();
    empty.unmount();
    setLocation('/o/acme/environments', '?status=failed');
    const filtered = renderAs(
      'developer',
      <EnvironmentsPage />,
      routes({ [`GET ${base}/environments`]: { body: page([]) } }),
    );
    expect(await screen.findByText('No environments match these filters')).toBeTruthy();
    filtered.unmount();
    setLocation('/o/acme/environments');
    const failing = renderAs(
      'developer',
      <EnvironmentsPage />,
      routes({ [`GET ${base}/environments`]: { status: 500, body: errorBody('INTERNAL') } }),
    );
    expect(await screen.findByText('Server error')).toBeTruthy();
    expect(screen.getByRole('button', { name: /retry/i })).toBeTruthy();
    failing.unmount();
    let calls = 0;
    renderAs(
      'developer',
      <EnvironmentsPage />,
      routes({
        [`GET ${base}/environments`]: (call: Call) => {
          calls += 1;
          return call.search.includes('cursor=c2')
            ? { body: page([makeEnvironment(9, { name: 'omega' })]) }
            : { body: page([makeEnvironment(1, { name: 'alpha' })], 'c2') };
        },
      }),
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    expect(await screen.findByRole('link', { name: 'omega' })).toBeTruthy();
    expect(calls).toBe(2);
  });
});

describe('S-11 filters live in the URL', () => {
  it('reads the filters from the URL into the request and the controls', async () => {
    setLocation(
      '/o/acme/environments',
      `?status=failed&status=ready&projectId=${PROJECT_ID}&q=alp&includeDeleted=true`,
    );
    const { calls } = renderAs('developer', <EnvironmentsPage />, routes());
    await screen.findByRole('link', { name: 'alpha' });
    const request = calls.find((c) => c.path === `${base}/environments`);
    const params = new URLSearchParams(request?.search);
    expect(params.getAll('status')).toEqual(['failed', 'ready']);
    expect(params.get('projectId')).toBe(PROJECT_ID);
    expect(params.get('q')).toBe('alp');
    expect(params.get('includeDeleted')).toBe('true');
    expect(screen.getByRole<HTMLInputElement>('searchbox', { name: /Search by name/ }).value).toBe('alp');
    expect(screen.getByRole('checkbox', { name: 'Failed' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('checkbox', { name: 'Show deleted' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByLabelText<HTMLSelectElement>('Project').value).toBe(PROJECT_ID);
  });

  it('puts a changed status, project, target and "Show deleted" in the URL', async () => {
    renderAs('developer', <EnvironmentsPage />, routes());
    await screen.findByRole('link', { name: 'alpha' });
    await userEvent.click(screen.getByRole('checkbox', { name: 'Ready' }));
    expect(router.replace).toHaveBeenLastCalledWith('/o/acme/environments?status=ready');
    await userEvent.selectOptions(screen.getByLabelText('Project'), PROJECT_ID);
    expect(router.replace).toHaveBeenLastCalledWith(`/o/acme/environments?projectId=${PROJECT_ID}`);
    await userEvent.selectOptions(screen.getByLabelText('Target'), aws.id);
    expect(router.replace).toHaveBeenLastCalledWith(`/o/acme/environments?targetId=${aws.id}`);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Show deleted' }));
    expect(router.replace).toHaveBeenLastCalledWith('/o/acme/environments?includeDeleted=true');
  });

  it('commits the search text after a short pause, and on Enter at once', async () => {
    renderAs('developer', <EnvironmentsPage />, routes());
    await screen.findByRole('link', { name: 'alpha' });
    const box = screen.getByRole('searchbox', { name: /Search by name/ });
    await userEvent.type(box, 'be');
    expect(router.replace).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(router.replace).toHaveBeenLastCalledWith('/o/acme/environments?q=be');
    });
    await userEvent.type(box, 'ta{Enter}');
    expect(router.replace).toHaveBeenLastCalledWith('/o/acme/environments?q=beta');
  });
});

describe('S-11 the / key', () => {
  it('focuses the search box when focus is not in a text field', async () => {
    renderAs('developer', <EnvironmentsPage />, routes());
    await screen.findByRole('link', { name: 'alpha' });
    await userEvent.keyboard('/');
    expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: /Search by name/ }));
    expect(screen.getByRole<HTMLInputElement>('searchbox', { name: /Search by name/ }).value).toBe('');
  });

  it('does nothing while the user types in another field, so a slash can be typed', async () => {
    renderAs('developer', <EnvironmentsPage />, routes());
    await screen.findByRole('link', { name: 'alpha' });
    const select = screen.getByLabelText('Project');
    select.focus();
    await userEvent.keyboard('/');
    expect(document.activeElement).toBe(select);
    const box = screen.getByRole<HTMLInputElement>('searchbox', { name: /Search by name/ });
    await userEvent.click(box);
    await userEvent.keyboard('a/b');
    expect(box.value).toBe('a/b');
  });

  it('works from a link or button too, but ignores a slash with a modifier', async () => {
    renderAs('developer', <EnvironmentsPage />, routes());
    const link = await screen.findByRole('link', { name: 'alpha' });
    link.focus();
    await userEvent.keyboard('{Control>}/{/Control}');
    expect(document.activeElement).toBe(link);
    await userEvent.keyboard('/');
    expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: /Search by name/ }));
  });
});
