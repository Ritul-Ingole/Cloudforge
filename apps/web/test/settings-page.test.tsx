import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Component } from 'react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsSectionPage from '../src/app/o/[orgSlug]/settings/[section]/page';
import { GeneralSettings } from '../src/components/settings/GeneralSettings';
import { NotFoundSignal, resetNavigation, setParams } from './navigation-mock';
import { base, MEMBERS, renderAs } from './settings-fixtures';
import { errorBody } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

const org = {
  id: '0193f6a2-0000-7000-8000-0000000000a0',
  slug: 'acme',
  name: 'Acme Inc',
  role: 'owner',
  createdAt: '2027-01-01T10:00:00.000Z',
};

class Boundary extends Component<{ children: ReactNode }, { error: unknown }> {
  override state = { error: null as unknown };
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  override render() {
    return this.state.error instanceof NotFoundSignal ? <p>not found</p> : this.props.children;
  }
}

beforeEach(() => {
  resetNavigation();
});

describe('settings sub-navigation', () => {
  it.each([
    ['owner', ['General', 'Members', 'API keys', 'Targets', 'Policy', 'Secrets', 'GitHub', 'Webhooks']],
    ['admin', ['General', 'Members', 'API keys', 'Targets', 'Policy', 'Secrets', 'GitHub', 'Webhooks']],
    ['developer', ['General', 'Members', 'Targets', 'Policy']],
    ['viewer', ['General', 'Members', 'Targets', 'Policy']],
  ] as const)('lists only the sections a %s may read', async (role, expected) => {
    setParams({ section: 'general' });
    renderAs(role, <SettingsSectionPage />, { [`GET ${base}`]: { body: { ...org, role } } });
    const nav = await screen.findByRole('navigation', { name: 'Settings sections' });
    expect(
      within(nav)
        .getAllByRole('link')
        .map((a) => a.textContent),
    ).toEqual(expected);
    expect(within(nav).getByRole('link', { name: 'General' }).getAttribute('aria-current')).toBe('page');
  });
});

describe('direct URLs', () => {
  it.each(['secrets', 'api-keys', 'webhooks'])(
    'shows the forbidden state for a developer on %s and requests nothing',
    async (section) => {
      setParams({ section });
      const { calls } = renderAs('developer', <SettingsSectionPage />, {});
      expect(await screen.findByText('Access denied')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Set secret|Create API key/ })).toBeNull();
      expect(calls.some((c) => /secrets|api-keys|webhook-subscriptions/.test(c.path))).toBe(false);
    },
  );

  it('shows the not-found page for an unknown section', async () => {
    setParams({ section: 'nope' });
    renderAs(
      'owner',
      <Boundary>
        <SettingsSectionPage />
      </Boundary>,
      {},
    );
    expect(await screen.findByText('not found')).toBeTruthy();
  });

  it('renders the webhooks section for an admin (no longer a placeholder)', async () => {
    setParams({ section: 'webhooks' });
    renderAs('admin', <SettingsSectionPage />, { [`GET ${base}/webhook-subscriptions`]: { body: [] } });
    expect(await screen.findByText('No webhooks')).toBeTruthy();
    expect(screen.queryByText('Available after setup')).toBeNull();
  });

  it('renders the GitHub section for the github section (no longer a placeholder)', async () => {
    setParams({ section: 'github' });
    renderAs('admin', <SettingsSectionPage />, {
      'GET /v1/github/app': { body: { enabled: false, appSlug: null } },
    });
    expect(await screen.findByText('GitHub App is not configured for this deployment.')).toBeTruthy();
    expect(screen.queryByText('Available after setup')).toBeNull();
  });

  it('renders the members section for a viewer without controls', async () => {
    setParams({ section: 'members' });
    renderAs('viewer', <SettingsSectionPage />, { [`GET ${base}/members`]: { body: MEMBERS } });
    expect(await screen.findByText('Carol')).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
  });
});

describe('general settings', () => {
  it('lets an owner rename the organization and toasts after the server confirms', async () => {
    const { calls } = renderAs('owner', <GeneralSettings />, {
      [`GET ${base}`]: { body: org },
      [`PATCH ${base}`]: { body: { ...org, name: 'Acme Renamed' } },
    });
    const input = await screen.findByLabelText('Organization name');
    await userEvent.clear(input);
    await userEvent.type(input, 'Acme Renamed');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findAllByText('Organization name saved.')).length).toBeGreaterThan(0);
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ name: 'Acme Renamed' });
    expect(screen.getByText('acme')).toBeTruthy();
  });

  it('keeps Save off for an unchanged or empty name', async () => {
    renderAs('admin', <GeneralSettings />, { [`GET ${base}`]: { body: { ...org, role: 'admin' } } });
    const save = await screen.findByRole<HTMLButtonElement>('button', { name: 'Save' });
    expect(save.disabled).toBe(true);
    await userEvent.clear(screen.getByLabelText('Organization name'));
    expect(save.disabled).toBe(true);
    expect(screen.getByText('Enter a name of 1 to 100 characters.')).toBeTruthy();
  });

  it('shows a 403 from the API inline', async () => {
    renderAs('admin', <GeneralSettings />, {
      [`GET ${base}`]: { body: { ...org, role: 'admin' } },
      [`PATCH ${base}`]: { status: 403, body: errorBody('FORBIDDEN') },
    });
    const input = await screen.findByLabelText('Organization name');
    await userEvent.type(input, ' 2');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText("You don't have permission to do this.")).toBeTruthy();
  });

  it.each(['developer', 'viewer'] as const)('is read-only for a %s', async (role) => {
    renderAs(role, <GeneralSettings />, { [`GET ${base}`]: { body: { ...org, role } } });
    expect(await screen.findByText('Acme Inc')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    await waitFor(() => {
      expect(screen.getByText('acme')).toBeTruthy();
    });
  });
});
