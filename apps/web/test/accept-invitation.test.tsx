import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AcceptInvitationPage from '../src/app/invitations/accept/page';
import { resetNavigation, router, setLocation } from './navigation-mock';
import { errorBody, makeSession, renderWithApi } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

const org = {
  id: '0193f6a2-0000-7000-8000-0000000000b2',
  slug: 'globex',
  name: 'Globex',
  role: 'developer',
  createdAt: '2027-01-05T10:22:31.123Z',
};

beforeEach(() => {
  resetNavigation();
  setLocation('/invitations/accept', '?token=tok-123');
});

describe('S-03 accept invitation', () => {
  it('shows "Join organization" with Accept and Cancel', async () => {
    renderWithApi(<AcceptInvitationPage />, { 'GET /v1/session': { body: makeSession() } });
    expect(await screen.findByRole('heading', { name: 'Join organization' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Accept' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
  });

  it('accepts with the token from the URL and opens the organization', async () => {
    const { calls } = renderWithApi(<AcceptInvitationPage />, {
      'GET /v1/session': { body: makeSession() },
      'POST /v1/invitations/accept': { body: org },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    await waitFor(() => {
      expect(router.push).toHaveBeenCalledWith('/o/globex');
    });
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ token: 'tok-123' });
  });

  it('cancels back to the start page without calling the API', async () => {
    const { calls } = renderWithApi(<AcceptInvitationPage />, { 'GET /v1/session': { body: makeSession() } });
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(router.push).toHaveBeenCalledWith('/');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it.each([
    ['INVITATION_INVALID', 422, 'This invitation is not valid. Ask for a new one.'],
    ['INVITATION_EXPIRED', 410, 'This invitation has expired. Ask an administrator to send a new one.'],
    ['CONFLICT', 409, 'You are already a member of this organization.'],
  ])('maps %s to a clear message', async (code, status, message) => {
    renderWithApi(<AcceptInvitationPage />, {
      'GET /v1/session': { body: makeSession() },
      'POST /v1/invitations/accept': { status, body: errorBody(code) },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(router.push).not.toHaveBeenCalled();
  });

  it('never prints the invitation token', async () => {
    const { container } = renderWithApi(<AcceptInvitationPage />, {
      'GET /v1/session': { body: makeSession() },
      'POST /v1/invitations/accept': { status: 422, body: errorBody('INVITATION_INVALID') },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    await screen.findByText(/not valid/);
    expect(container.textContent).not.toContain('tok-123');
  });

  it('explains a link without a token', async () => {
    setLocation('/invitations/accept', '');
    renderWithApi(<AcceptInvitationPage />, { 'GET /v1/session': { body: makeSession() } });
    expect(await screen.findByText('Invitation link is incomplete')).toBeTruthy();
  });

  it('sends a signed-out visitor to sign-in and keeps the token in returnTo', async () => {
    renderWithApi(<AcceptInvitationPage />, {
      'GET /v1/session': { status: 401, body: errorBody('UNAUTHENTICATED') },
    });
    await waitFor(() => {
      expect(router.replace).toHaveBeenCalledWith(
        `/sign-in?returnTo=${encodeURIComponent('/invitations/accept?token=tok-123')}`,
      );
    });
  });
});
