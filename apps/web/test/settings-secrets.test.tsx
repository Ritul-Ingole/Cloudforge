import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SecretsSettings } from '../src/components/settings/SecretsSettings';
import { resetNavigation } from './navigation-mock';
import { base, renderAs } from './settings-fixtures';
import { errorBody } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

const VALUE = 'PLAINTEXT-VALUE-s3cr3t-9f8e7d';
const secret = {
  name: 'db-password',
  createdAt: '2027-01-01T10:00:00.000Z',
  updatedAt: '2027-01-02T10:00:00.000Z',
};

beforeEach(() => {
  resetNavigation();
});

describe('secrets', () => {
  it('lists names only and says values are never displayed', async () => {
    renderAs('owner', <SecretsSettings />, { [`GET ${base}/secrets`]: { body: [secret] } });
    expect(await screen.findByText('db-password')).toBeTruthy();
    expect(screen.getByText('Secret values are write-only. Only names are shown here.')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/ciphertext/i);
  });

  it('uses a password input with new-password autocomplete and "Value is never displayed" help', async () => {
    renderAs('owner', <SecretsSettings />, { [`GET ${base}/secrets`]: { body: [] } });
    await userEvent.click(await screen.findByRole('button', { name: 'Set secret' }));
    const dialog = await screen.findByRole('dialog', { name: 'Set secret' });
    const input = within(dialog).getByLabelText<HTMLInputElement>('Value');
    expect(input.type).toBe('password');
    expect(input.getAttribute('autocomplete')).toBe('new-password');
    expect(within(dialog).getByText(/Value is never displayed/)).toBeTruthy();
  });

  it('sends the value only in the request body and never keeps it anywhere afterwards', async () => {
    const { calls, queryClient } = renderAs('owner', <SecretsSettings />, {
      [`GET ${base}/secrets`]: { body: [] },
      [`PUT ${base}/secrets/api-token`]: { body: { ...secret, name: 'api-token' } },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Set secret' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Name'), 'api-token');
    await userEvent.type(within(dialog).getByLabelText('Value'), VALUE);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save secret' }));
    expect((await screen.findAllByText('Secret api-token saved.')).length).toBeGreaterThan(0);

    const put = calls.find((c) => c.method === 'PUT');
    expect(put?.body).toEqual({ value: VALUE });
    expect(put?.path).toBe(`${base}/secrets/api-token`);
    expect(JSON.stringify(calls.map((c) => c.path))).not.toContain('PLAINTEXT');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(document.body.textContent).not.toContain('PLAINTEXT');
    await waitFor(() => {
      expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
    });
    const keys = JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map((q) => [q.queryKey, q.state.data]),
    );
    expect(keys).not.toContain('PLAINTEXT');
    expect(
      JSON.stringify(window.localStorage) + JSON.stringify(window.sessionStorage) + document.cookie,
    ).not.toContain('PLAINTEXT');
  });

  it('clears the value after a failed save and does not echo it in the error', async () => {
    renderAs('owner', <SecretsSettings />, {
      [`GET ${base}/secrets`]: { body: [] },
      [`PUT ${base}/secrets/api-token`]: { status: 500, body: errorBody('INTERNAL') },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Set secret' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Name'), 'api-token');
    await userEvent.type(within(dialog).getByLabelText('Value'), VALUE);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save secret' }));
    expect(await within(dialog).findByText('Server error')).toBeTruthy();
    expect(within(dialog).getByLabelText<HTMLInputElement>('Value').value).toBe('');
    expect(document.body.textContent).not.toContain('PLAINTEXT');
  });

  it('clears the typed value when the dialog is closed without saving', async () => {
    renderAs('owner', <SecretsSettings />, { [`GET ${base}/secrets`]: { body: [] } });
    await userEvent.click(await screen.findByRole('button', { name: 'Set secret' }));
    let dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Value'), VALUE);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Set secret' }));
    dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText<HTMLInputElement>('Value').value).toBe('');
  });

  it('validates the name and value before sending', async () => {
    const { calls } = renderAs('owner', <SecretsSettings />, { [`GET ${base}/secrets`]: { body: [] } });
    await userEvent.click(await screen.findByRole('button', { name: 'Set secret' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Name'), 'Bad_Name');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save secret' }));
    expect(await within(dialog).findByText('This name is not allowed.')).toBeTruthy();
    expect(within(dialog).getByText('Enter a value of 1 to 4096 characters.')).toBeTruthy();
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('replaces an existing secret with a fixed name', async () => {
    const { calls } = renderAs('admin', <SecretsSettings />, {
      [`GET ${base}/secrets`]: { body: [secret] },
      [`PUT ${base}/secrets/db-password`]: { body: secret },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Replace db-password' }));
    const dialog = await screen.findByRole('dialog', { name: 'Replace secret' });
    expect(within(dialog).queryByLabelText('Name')).toBeNull();
    await userEvent.type(within(dialog).getByLabelText('Value'), VALUE);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save secret' }));
    await waitFor(() => {
      expect(calls.some((c) => c.method === 'PUT')).toBe(true);
    });
  });

  it('deletes after a confirmation, and shows a conflict inline', async () => {
    const { calls } = renderAs('owner', <SecretsSettings />, {
      [`GET ${base}/secrets`]: { body: [secret] },
      [`DELETE ${base}/secrets/db-password`]: {
        status: 409,
        body: errorBody('CONFLICT', 'The secret is used by a plan that is not finished.'),
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Delete db-password' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete secret' });
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    expect(
      await within(dialog).findByText('The secret is used by a plan that is not finished.'),
    ).toBeTruthy();
    expect(screen.getByText('db-password')).toBeTruthy();
  });
});
