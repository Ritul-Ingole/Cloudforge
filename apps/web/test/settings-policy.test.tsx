import { DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PolicySettings } from '../src/components/settings/PolicySettings';
import { resetNavigation } from './navigation-mock';
import { base, renderAs } from './settings-fixtures';
import { errorBody } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

const policy = (version: number, over: Record<string, unknown> = {}) => ({
  version,
  settings: { ...DEFAULT_ORG_POLICY, ...over },
  updatedAt: '2027-01-02T10:00:00.000Z',
});
const reply = (version: number, over: Record<string, unknown> = {}) => ({
  body: policy(version, over),
  headers: { ETag: `"${String(version)}"` },
});

// The fake fetch has no header support, so the ETag falls back to the version in the body.
const get = (version: number, over: Record<string, unknown> = {}) => ({
  [`GET ${base}/policy`]: { body: policy(version, over) },
});

const setField = async (label: string | RegExp, value: string) => {
  const input = await screen.findByLabelText(label);
  await userEvent.clear(input);
  await userEvent.type(input, value);
};

beforeEach(() => {
  resetNavigation();
});

describe('policy form', () => {
  it('renders every setting with its default as help text', async () => {
    renderAs('owner', <PolicySettings />, get(3));
    await screen.findByLabelText('Maximum TTL (hours)');
    for (const text of [
      'Allowed target kinds',
      'Allowed regions',
      'Maximum TTL (hours)',
      'Maximum lifetime (hours)',
      'Maximum extensions per environment',
      'Maximum component size',
      'Allowed images',
      'Maximum hourly cost (USD)',
      'Maximum total cost (USD)',
      'Fail on unknown cost',
      'Simulated',
      'Local Docker',
      'AWS',
      'Developers can approve plans for local targets',
      'Require a separate approver',
      'AI enabled',
      'AI requests per hour',
      'AI tokens per day',
    ]) {
      expect(screen.getAllByText(text).length, text).toBeGreaterThan(0);
    }
    expect(screen.getByText(/1 to 168\. Default: 72\./)).toBeTruthy();
    expect(screen.getByText(/A decimal number\. Default: 0\.50\./)).toBeTruthy();
    expect(screen.getByText(/Default: 200000\./)).toBeTruthy();
  });

  it('saves with If-Match set to the current ETag and toasts after the server confirms', async () => {
    const { calls } = renderAs('admin', <PolicySettings />, {
      ...get(3),
      [`PUT ${base}/policy`]: reply(4, { maxTtlHours: 48 }),
    });
    await setField('Maximum TTL (hours)', '48');
    await userEvent.click(screen.getByRole('button', { name: 'Save policy' }));
    expect((await screen.findAllByText('Policy saved.')).length).toBeGreaterThan(0);
    const put = calls.find((c) => c.method === 'PUT');
    expect(put?.headers.get('if-match')).toBe('"3"');
    expect((put?.body as { settings: { maxTtlHours: number; quotas: unknown } }).settings.maxTtlHours).toBe(
      48,
    );
    expect((put?.body as { settings: { quotas: unknown } }).settings.quotas).toEqual(
      DEFAULT_ORG_POLICY.quotas,
    );
  });

  it('shows the Reload banner on VERSION_CONFLICT and reloads the current policy', async () => {
    let current = policy(3);
    const { calls } = renderAs('owner', <PolicySettings />, {
      [`GET ${base}/policy`]: () => ({ body: current }),
      [`PUT ${base}/policy`]: { status: 409, body: errorBody('VERSION_CONFLICT') },
    });
    await setField('Maximum TTL (hours)', '48');
    await userEvent.click(screen.getByRole('button', { name: 'Save policy' }));
    expect(await screen.findByText('This was changed by someone else')).toBeTruthy();
    current = policy(4, { maxTtlHours: 10 });
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLInputElement>('Maximum TTL (hours)').value).toBe('10');
    });
    expect(screen.queryByText('This was changed by someone else')).toBeNull();
    expect(
      calls.filter((c) => c.method === 'GET' && c.path.endsWith('/policy')).length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('validates ranges inline and sends nothing', async () => {
    const { calls } = renderAs('owner', <PolicySettings />, get(3));
    await setField('Maximum TTL (hours)', '0');
    await setField('Maximum hourly cost (USD)', 'abc');
    await userEvent.click(screen.getByRole('button', { name: 'Save policy' }));
    expect((await screen.findAllByText(/This value is not allowed/)).length).toBe(2);
    expect(screen.getByLabelText('Maximum TTL (hours)').getAttribute('aria-invalid')).toBe('true');
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('shows a 403 from the API inline', async () => {
    renderAs('admin', <PolicySettings />, {
      ...get(3),
      [`PUT ${base}/policy`]: { status: 403, body: errorBody('FORBIDDEN') },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Save policy' }));
    expect(await screen.findByText("You don't have permission to do this.")).toBeTruthy();
  });

  it.each(['developer', 'viewer'] as const)(
    'shows a read-only summary with no inputs for a %s',
    async (role) => {
      renderAs(role, <PolicySettings />, get(3, { maxTtlHours: 24 }));
      const summary = await screen.findByText('Maximum TTL (hours)');
      expect(summary.closest('dl')?.textContent).toContain('24');
      expect(screen.queryByRole('textbox')).toBeNull();
      expect(screen.queryByRole('switch')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Save policy' })).toBeNull();
      expect(within(document.body).queryByRole('checkbox')).toBeNull();
      expect(reply(1).headers.ETag).toBe('"1"');
    },
  );
});
