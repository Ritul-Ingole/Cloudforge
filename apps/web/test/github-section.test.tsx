import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GithubSection } from '../src/components/settings/GithubSection';
import { navigateToExternal } from '../src/lib/navigate';
import { resetNavigation, setLocation } from './navigation-mock';
import { base, uuid } from './projects-fixtures';
import { renderAs } from './settings-fixtures';
import { errorBody } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));
vi.mock('../src/lib/navigate', () => ({ navigateToExternal: vi.fn(() => true) }));

beforeEach(() => {
  resetNavigation();
  vi.mocked(navigateToExternal).mockReset();
  vi.mocked(navigateToExternal).mockReturnValue(true);
});

const enabled = { 'GET /v1/github/app': { body: { enabled: true, appSlug: 'cloudforge' } } };
const installation = (n: number, over = {}) => ({
  id: uuid(600 + n),
  installationId: 40 + n,
  accountLogin: `acme-${String(n)}`,
  accountType: 'Organization',
  repositorySelection: 'all',
  suspendedAt: null,
  ...over,
});

describe('settings: GitHub', () => {
  it('says the App is not configured when GitHub is disabled, without install controls', async () => {
    renderAs('owner', <GithubSection />, {
      'GET /v1/github/app': { body: { enabled: false, appSlug: null } },
    });
    expect(await screen.findByText('GitHub App is not configured for this deployment.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Install GitHub App' })).toBeNull();
  });

  it('lists installations with account, type, repository selection and status', async () => {
    renderAs('owner', <GithubSection />, {
      ...enabled,
      [`GET ${base}/github/installations`]: {
        body: [
          installation(1),
          installation(2, { repositorySelection: 'selected', suspendedAt: '2027-01-02T10:00:00.000Z' }),
        ],
      },
    });
    const table = await screen.findByRole('table', { name: 'GitHub App installations' });
    const first = within(table).getByRole('rowheader', { name: 'acme-1' }).closest('tr') as HTMLElement;
    expect(first.textContent).toContain('Organization');
    expect(first.textContent).toContain('All repositories');
    expect(within(first).getByText('Active')).toBeTruthy();
    const second = within(table).getByRole('rowheader', { name: 'acme-2' }).closest('tr') as HTMLElement;
    expect(second.textContent).toContain('Selected repositories');
    expect(within(second).getByText('Suspended')).toBeTruthy();
  });

  it('shows an empty state for no installations', async () => {
    renderAs('owner', <GithubSection />, { ...enabled, [`GET ${base}/github/installations`]: { body: [] } });
    expect(await screen.findByText('No installations yet')).toBeTruthy();
  });

  it('shows the success banner for ?installed=1 and not otherwise', async () => {
    setLocation('/o/acme/settings/github', '?installed=1');
    const view = renderAs('owner', <GithubSection />, {
      ...enabled,
      [`GET ${base}/github/installations`]: { body: [] },
    });
    expect(await screen.findByText('GitHub App installed')).toBeTruthy();
    view.unmount();
    setLocation('/o/acme/settings/github');
    renderAs('owner', <GithubSection />, { ...enabled, [`GET ${base}/github/installations`]: { body: [] } });
    await screen.findByText('No installations yet');
    expect(screen.queryByText('GitHub App installed')).toBeNull();
  });

  it('offers the install button to github.manage only (owner and admin), not to a developer', async () => {
    const routes = { ...enabled, [`GET ${base}/github/installations`]: { body: [] } };
    const owner = renderAs('owner', <GithubSection />, routes);
    expect(await screen.findByRole('button', { name: 'Install GitHub App' })).toBeTruthy();
    owner.unmount();
    renderAs('developer', <GithubSection />, routes);
    await screen.findByText('No installations yet');
    expect(screen.queryByRole('button', { name: 'Install GitHub App' })).toBeNull();
  });

  it('opens the install link through the https-only helper', async () => {
    renderAs('owner', <GithubSection />, {
      ...enabled,
      [`GET ${base}/github/installations`]: { body: [] },
      [`POST ${base}/github/install-links`]: {
        status: 201,
        body: { installUrl: 'https://github.com/apps/cloudforge/installations/new' },
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Install GitHub App' }));
    await waitFor(() => {
      expect(navigateToExternal).toHaveBeenCalledWith('https://github.com/apps/cloudforge/installations/new');
    });
  });

  it('says so when the helper refuses the link, and when the API fails', async () => {
    vi.mocked(navigateToExternal).mockReturnValue(false);
    const refused = renderAs('owner', <GithubSection />, {
      ...enabled,
      [`GET ${base}/github/installations`]: { body: [] },
      [`POST ${base}/github/install-links`]: { status: 201, body: { installUrl: 'http://evil.test' } },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Install GitHub App' }));
    expect(await screen.findByText('The install link was refused')).toBeTruthy();
    refused.unmount();
    renderAs('owner', <GithubSection />, {
      ...enabled,
      [`GET ${base}/github/installations`]: { body: [] },
      [`POST ${base}/github/install-links`]: { status: 500, body: errorBody('INTERNAL') },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Install GitHub App' }));
    expect(await screen.findByText('Server error')).toBeTruthy();
  });

  it('shows an error state with retry when the installations cannot be read', async () => {
    renderAs('owner', <GithubSection />, {
      ...enabled,
      [`GET ${base}/github/installations`]: { status: 500, body: errorBody('INTERNAL') },
    });
    expect(await screen.findByText('Server error')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});
