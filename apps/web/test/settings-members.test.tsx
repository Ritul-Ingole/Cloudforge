import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MembersSettings } from '../src/components/settings/MembersSettings';
import { resetNavigation, router } from './navigation-mock';
import { MEMBERS, ORG, base, makeMember, renderAs, uuid } from './settings-fixtures';
import { deferred, errorBody } from './test-utils';
import type { Reply } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

const INVITE_URL = 'http://localhost:3000/invitations/accept?token=SECRET-INVITE-TOKEN-123';
const invitation = {
  id: uuid(900),
  role: 'developer',
  expiresAt: '2099-01-10T10:00:00.000Z',
  createdAt: '2027-01-03T10:00:00.000Z',
  acceptedAt: null,
  revokedAt: null,
  createdBy: { kind: 'user', id: uuid(1), displayName: 'Alice' },
};
const members = { [`GET ${base}/members`]: { body: MEMBERS } };

const optionsOf = (select: HTMLElement) => Array.from(select.querySelectorAll('option')).map((o) => o.value);

beforeEach(() => {
  resetNavigation();
});

describe('members table', () => {
  it('lets an owner pick any role for every member', async () => {
    renderAs('owner', <MembersSettings />, members);
    const select = await screen.findByLabelText('Role of Bob');
    expect(optionsOf(select)).toEqual(['owner', 'admin', 'developer', 'viewer']);
  });

  it('shows an admin the owner row disabled and never offers owner as a role', async () => {
    // Alice (the signed-in user) is an admin here; Bob is the owner.
    renderAs('admin', <MembersSettings />, {
      [`GET ${base}/members`]: {
        body: [
          makeMember(1, 'Alice', 'admin', ME_ID),
          makeMember(2, 'Bob', 'owner'),
          makeMember(3, 'Carol', 'developer'),
          makeMember(4, 'Dave', 'viewer'),
        ],
      },
    });
    const ownerSelect = await screen.findByLabelText<HTMLSelectElement>('Role of Bob');
    expect(ownerSelect.disabled).toBe(true);
    expect(optionsOf(ownerSelect)).toEqual(['owner']);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Remove Bob' }).disabled).toBe(true);
    const carol = screen.getByLabelText<HTMLSelectElement>('Role of Carol');
    expect(carol.disabled).toBe(false);
    expect(optionsOf(carol)).toEqual(['admin', 'developer', 'viewer']);
  });

  it.each(['developer', 'viewer'] as const)('renders no controls at all for a %s', async (role) => {
    renderAs(role, <MembersSettings />, members);
    await screen.findByText('Bob');
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('button', { name: /Remove|Leave/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Invite member' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Invitations' })).toBeNull();
  });

  it('changes a role only after the server confirms, then shows a toast', async () => {
    const gate = deferred<Reply>();
    let list = MEMBERS;
    const { calls } = renderAs('owner', <MembersSettings />, {
      [`GET ${base}/members`]: () => ({ body: list }),
      [`PATCH ${base}/members/${uuid(3)}`]: () => gate.promise,
    });
    const select = await screen.findByLabelText<HTMLSelectElement>('Role of Carol');
    await userEvent.selectOptions(select, 'admin');
    expect(select.value).toBe('developer');
    expect(screen.queryByText(/Carol is now admin/)).toBeNull();
    list = [...MEMBERS.slice(0, 2), makeMember(3, 'Carol', 'admin'), makeMember(4, 'Dave', 'viewer')];
    gate.resolve({ body: makeMember(3, 'Carol', 'admin') });
    expect((await screen.findAllByText('Carol is now admin.')).length).toBeGreaterThan(0);
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLSelectElement>('Role of Carol').value).toBe('admin');
    });
    const patch = calls.find((c) => c.method === 'PATCH');
    expect(patch?.body).toEqual({ role: 'admin' });
    expect(patch?.headers.get('x-csrf-token')).toBeTruthy();
  });

  it('shows LAST_OWNER inline on the row and keeps the role', async () => {
    renderAs('owner', <MembersSettings />, {
      ...members,
      [`PATCH ${base}/members/${ME_ID}`]: { status: 409, body: errorBody('LAST_OWNER') },
    });
    const select = await screen.findByLabelText<HTMLSelectElement>('Role of Alice');
    await userEvent.selectOptions(select, 'admin');
    expect(await screen.findByText('An organization needs at least one owner.')).toBeTruthy();
    expect(select.value).toBe('owner');
    expect(screen.queryByText(/is now/)).toBeNull();
  });

  it('shows a 403 from the API inline instead of crashing', async () => {
    renderAs('admin', <MembersSettings />, {
      ...members,
      [`PATCH ${base}/members/${uuid(3)}`]: { status: 403, body: errorBody('FORBIDDEN') },
    });
    await userEvent.selectOptions(await screen.findByLabelText('Role of Carol'), 'viewer');
    expect(await screen.findByText("You don't have permission to do this.")).toBeTruthy();
    expect(screen.getByLabelText('Role of Carol')).toBeTruthy();
  });

  it('asks for confirmation naming the member before removing, then removes after the server confirms', async () => {
    let list = MEMBERS;
    const { calls } = renderAs('owner', <MembersSettings />, {
      [`GET ${base}/members`]: () => ({ body: list }),
      [`DELETE ${base}/members/${uuid(4)}`]: () => {
        list = MEMBERS.slice(0, 3);
        return { status: 204 };
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Remove Dave' }));
    const dialog = await screen.findByRole('dialog', { name: 'Remove member' });
    expect(within(dialog).getAllByText(/Dave will lose access to Acme Inc/).length).toBeGreaterThan(0);
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect((await screen.findAllByText('Member removed.')).length).toBeGreaterThan(0);
    await waitFor(() => {
      expect(screen.queryByText('Dave')).toBeNull();
    });
  });

  it('shows LAST_OWNER inside the leave dialog and stays on the page', async () => {
    renderAs('owner', <MembersSettings />, {
      ...members,
      [`DELETE ${base}/members/${ME_ID}`]: { status: 409, body: errorBody('LAST_OWNER') },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Leave organization Alice' }));
    const dialog = await screen.findByRole('dialog', { name: 'Leave organization' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Leave' }));
    expect(await within(dialog).findByText('An organization needs at least one owner.')).toBeTruthy();
    expect(router.replace).not.toHaveBeenCalled();
  });
});

describe('invitations', () => {
  const createRoute = {
    [`POST ${base}/invitations`]: {
      status: 201,
      body: { invitation, token: 'SECRET-INVITE-TOKEN-123', acceptUrl: INVITE_URL },
    },
  };

  it('shows the link once with a copy button, then drops it from the DOM and every cache', async () => {
    const { queryClient, calls } = renderAs('owner', <MembersSettings />, { ...members, ...createRoute });
    await userEvent.click(await screen.findByRole('button', { name: 'Invite member' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite member' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create invitation' }));
    expect(await within(dialog).findByText(INVITE_URL)).toBeTruthy();
    expect(within(dialog).getByText('This link is shown only once.')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: /Copy invitation link/ })).toBeTruthy();
    expect(calls.find((c) => c.method === 'POST')?.headers.get('idempotency-key')).toBeTruthy();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(document.body.textContent).not.toContain('SECRET-INVITE-TOKEN-123');
    await waitFor(() => {
      expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
    });
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain('SECRET-INVITE');
    expect(JSON.stringify(window.localStorage) + JSON.stringify(window.sessionStorage)).not.toContain(
      'SECRET-INVITE',
    );
  });

  it('does not offer the owner role to an admin', async () => {
    renderAs('admin', <MembersSettings />, { ...members, ...createRoute });
    await userEvent.click(await screen.findByRole('button', { name: 'Invite member' }));
    expect(optionsOf(await screen.findByLabelText('Role'))).toEqual(['admin', 'developer', 'viewer']);
  });

  it('lists invitations and revokes after a confirmation', async () => {
    let list = [invitation];
    const { calls } = renderAs('owner', <MembersSettings />, {
      ...members,
      [`GET ${base}/invitations`]: () => ({ body: list }),
      [`DELETE ${base}/invitations/${invitation.id}`]: () => {
        list = [];
        return { status: 204 };
      },
    });
    await userEvent.click(await screen.findByRole('tab', { name: 'Invitations' }));
    expect(await screen.findByText('Pending')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /Revoke developer invitation/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Revoke invitation' });
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Revoke' }));
    expect((await screen.findAllByText('Invitation revoked.')).length).toBeGreaterThan(0);
    expect(await screen.findByText('No invitations')).toBeTruthy();
    expect(ORG).toBeTruthy();
  });
});

const ME_ID = '0193f6a2-0000-7000-8000-000000000001';
