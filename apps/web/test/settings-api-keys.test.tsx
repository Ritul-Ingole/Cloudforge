import type { ApiKeyDto } from '@cloudforge/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiKeysSettings } from '../src/components/settings/ApiKeysSettings';
import { resetNavigation } from './navigation-mock';
import { base, renderAs, uuid } from './settings-fixtures';
import { errorBody } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

const SECRET = 'cfk_ABCDEFGHJKMN_SECRET-KEY-VALUE-0123456789-abcdefghijklmnop';
const key: ApiKeyDto = {
  id: uuid(500),
  name: 'ci',
  keyPrefix: 'cfk_ABCDEFGHJKMN',
  scopes: ['read'],
  createdAt: '2027-01-01T10:00:00.000Z',
  lastUsedAt: null,
  expiresAt: null,
  revokedAt: null,
};
const created = { apiKey: { ...key, name: 'deploy' }, secret: SECRET };

beforeEach(() => {
  resetNavigation();
});

describe('API keys', () => {
  it('shows the key once and removes it from the DOM, caches and storage when the dialog closes', async () => {
    const { queryClient, calls } = renderAs('owner', <ApiKeysSettings />, {
      [`GET ${base}/api-keys`]: { body: [key] },
      [`POST ${base}/api-keys`]: { status: 201, body: created },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Create API key' }));
    const dialog = await screen.findByRole('dialog', { name: 'Create API key' });
    await userEvent.type(within(dialog).getByLabelText('Name'), 'deploy');
    await userEvent.click(within(dialog).getByRole('checkbox', { name: /environments:write/ }));
    await userEvent.type(within(dialog).getByLabelText(/Expires after/), '30');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create API key' }));

    expect(await within(dialog).findByText(SECRET)).toBeTruthy();
    expect(within(dialog).getByText('This key is shown only once.')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: /Copy api key/i })).toBeTruthy();
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.body).toEqual({ name: 'deploy', scopes: ['read', 'environments:write'], expiresInDays: 30 });
    expect(post?.headers.get('idempotency-key')).toBeTruthy();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(document.body.textContent).not.toContain('SECRET-KEY-VALUE');
    await waitFor(() => {
      expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
    });
    const cached = JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map((q) => q.state.data),
    );
    expect(cached).not.toContain('SECRET-KEY-VALUE');
    expect(
      JSON.stringify(window.localStorage) + JSON.stringify(window.sessionStorage) + document.cookie,
    ).not.toContain('SECRET-KEY-VALUE');
  });

  it('validates the name and at least one scope before calling the API', async () => {
    const { calls } = renderAs('owner', <ApiKeysSettings />, { [`GET ${base}/api-keys`]: { body: [] } });
    await userEvent.click(await screen.findByRole('button', { name: 'Create API key' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('checkbox', { name: /read/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create API key' }));
    expect(await within(dialog).findByText('Enter a name of 1 to 100 characters.')).toBeTruthy();
    expect(within(dialog).getByText('Choose at least one scope.')).toBeTruthy();
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('shows a 403 from the API inline in the dialog', async () => {
    renderAs('admin', <ApiKeysSettings />, {
      [`GET ${base}/api-keys`]: { body: [] },
      [`POST ${base}/api-keys`]: { status: 403, body: errorBody('FORBIDDEN') },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Create API key' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Name'), 'x');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create API key' }));
    expect(await within(dialog).findByText("You don't have permission to do this.")).toBeTruthy();
  });

  it('lists keys without any secret, and revokes after a confirmation that names the key', async () => {
    let list = [key];
    const { calls } = renderAs('owner', <ApiKeysSettings />, {
      [`GET ${base}/api-keys`]: () => ({ body: list }),
      [`DELETE ${base}/api-keys/${key.id}`]: () => {
        list = [{ ...key, revokedAt: '2027-01-02T10:00:00.000Z' }];
        return { status: 204 };
      },
    });
    expect(await screen.findByText('cfk_ABCDEFGHJKMN')).toBeTruthy();
    expect(screen.getByText('Active')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Revoke ci' }));
    const dialog = await screen.findByRole('dialog', { name: 'Revoke API key' });
    expect(within(dialog).getAllByText(/“ci”/).length).toBeGreaterThan(0);
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Revoke' }));
    expect((await screen.findAllByText('API key revoked.')).length).toBeGreaterThan(0);
    expect(await screen.findByText('Revoked')).toBeTruthy();
  });

  it('shows the empty state', async () => {
    renderAs('owner', <ApiKeysSettings />, { [`GET ${base}/api-keys`]: { body: [] } });
    expect(await screen.findByText('No API keys')).toBeTruthy();
  });

  it('shows a server error with its request ID and a retry', async () => {
    renderAs('owner', <ApiKeysSettings />, {
      [`GET ${base}/api-keys`]: { status: 500, body: errorBody('INTERNAL') },
    });
    expect(await screen.findByText('Server error')).toBeTruthy();
    expect(screen.getByText('0193f6a2-7c1e-7b11-9d7e-aaaaaaaaaaaa')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});
