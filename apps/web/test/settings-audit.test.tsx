import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AuditPage from '../src/app/o/[orgSlug]/audit/page';
import { AuditLog } from '../src/components/settings/AuditLog';
import { resetNavigation } from './navigation-mock';
import { base, renderAs, uuid } from './settings-fixtures';
import { errorBody, REQUEST_ID } from './test-utils';
import type { Call } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

const event = (n: number, action: string) => ({
  id: uuid(n),
  actor: { kind: 'user', id: uuid(1), displayName: 'Alice' },
  action,
  target: { kind: 'member', id: uuid(2) },
  outcome: 'success',
  requestId: REQUEST_ID,
  metadata: {},
  occurredAt: '2027-01-05T10:00:00.000Z',
});

const queryOf = (call: Call | undefined) => call?.search ?? '';

beforeEach(() => {
  resetNavigation();
});

describe('audit screen', () => {
  it('shows time, actor, action, target, outcome and request ID', async () => {
    renderAs('admin', <AuditLog />, {
      [`GET ${base}/audit-events`]: { body: { items: [event(10, 'member.removed')], nextCursor: null } },
    });
    expect(await screen.findByText('member.removed')).toBeTruthy();
    expect(screen.getByText('Alice')).toBeTruthy();
    expect(screen.getByText(/member 0193f6a2/)).toBeTruthy();
    expect(screen.getByText('success')).toBeTruthy();
    expect(screen.getByText(REQUEST_ID)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('loads the next page with the cursor from the previous one', async () => {
    const { calls } = renderAs('owner', <AuditLog />, {
      [`GET ${base}/audit-events`]: (call) =>
        call.search.includes('cursor=CURSOR-2')
          ? { body: { items: [event(12, 'target.updated')], nextCursor: null } }
          : { body: { items: [event(11, 'target.created')], nextCursor: 'CURSOR-2' } },
    });
    expect(await screen.findByText('target.created')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('target.updated')).toBeTruthy();
    expect(screen.getByText('target.created')).toBeTruthy();
    const second = calls.filter((c) => c.path.includes('audit-events'))[1];
    expect(queryOf(second)).toContain('cursor=CURSOR-2');
    expect(queryOf(calls.find((c) => c.path.includes('audit-events')))).not.toContain('cursor');
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('sends the filters and starts again from the first page', async () => {
    const { calls } = renderAs('owner', <AuditLog />, {
      [`GET ${base}/audit-events`]: { body: { items: [event(13, 'api_key.created')], nextCursor: null } },
    });
    await screen.findByText('api_key.created');
    await userEvent.type(screen.getByLabelText('Action'), 'api_key.created');
    await userEvent.type(screen.getByLabelText('Actor ID'), uuid(1));
    await userEvent.type(screen.getByLabelText('From'), '2027-01-05T08:00');
    await userEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    await waitFor(() => {
      expect(calls.filter((c) => c.path.includes('audit-events')).length).toBe(2);
    });
    const query = queryOf(calls.filter((c) => c.path.includes('audit-events'))[1]);
    expect(query).toContain('action=api_key.created');
    expect(query).toContain(`actorId=${uuid(1)}`);
    expect(query).toMatch(/from=2027-01-05T\d\d%3A\d\d%3A00\.000Z/);
    expect(query).not.toContain('cursor');
  });

  it('rejects a malformed actor ID inline without calling the API again', async () => {
    const { calls } = renderAs('owner', <AuditLog />, {
      [`GET ${base}/audit-events`]: { body: { items: [], nextCursor: null } },
    });
    await screen.findByText('No audit events');
    await userEvent.type(screen.getByLabelText('Actor ID'), 'not-a-uuid');
    await userEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    expect(await screen.findByText('Actor must be a user or API key ID (UUID).')).toBeTruthy();
    expect(calls.filter((c) => c.path.includes('audit-events'))).toHaveLength(1);
  });

  it('shows the error state with the request ID when loading fails', async () => {
    renderAs('owner', <AuditLog />, {
      [`GET ${base}/audit-events`]: { status: 500, body: errorBody('INTERNAL') },
    });
    expect(await screen.findByText('Server error')).toBeTruthy();
    expect(screen.getByText(REQUEST_ID)).toBeTruthy();
  });

  it.each(['developer', 'viewer'] as const)(
    'shows the forbidden state for a %s and requests nothing',
    async (role) => {
      const { calls } = renderAs(role, <AuditPage />, {});
      expect(await screen.findByText('Access denied')).toBeTruthy();
      expect(calls.some((c) => c.path.includes('audit-events'))).toBe(false);
    },
  );
});
