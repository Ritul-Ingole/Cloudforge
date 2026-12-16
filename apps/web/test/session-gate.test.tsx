import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionGate, useSession } from '../src/components/shell/session-gate';
import { STORAGE_KEYS } from '../src/lib/org-context';
import { resetNavigation, router, setLocation } from './navigation-mock';
import { errorBody, makeSession, renderWithApi, REQUEST_ID } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

function Probe() {
  return <p>hello {useSession().user.displayName}</p>;
}

beforeEach(() => {
  resetNavigation();
});
afterEach(() => {
  window.localStorage.clear();
});

describe('SessionGate', () => {
  it('shows the children once the session loads', async () => {
    renderWithApi(
      <SessionGate>
        <Probe />
      </SessionGate>,
      { 'GET /v1/session': { body: makeSession() } },
    );
    expect(await screen.findByText('hello Alice')).toBeTruthy();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('redirects to sign-in with the current path and query as returnTo on 401', async () => {
    setLocation('/invitations/accept', '?token=abc');
    renderWithApi(
      <SessionGate>
        <Probe />
      </SessionGate>,
      { 'GET /v1/session': { status: 401, body: errorBody('UNAUTHENTICATED') } },
    );
    await waitFor(() => {
      expect(router.replace).toHaveBeenCalledWith(
        `/sign-in?returnTo=${encodeURIComponent('/invitations/accept?token=abc')}`,
      );
    });
    expect(screen.queryByText(/hello/)).toBeNull();
  });

  it('redirects a user without memberships to onboarding in member mode', async () => {
    renderWithApi(
      <SessionGate mode="member">
        <Probe />
      </SessionGate>,
      { 'GET /v1/session': { body: makeSession([]) } },
    );
    await waitFor(() => {
      expect(router.replace).toHaveBeenCalledWith('/onboarding');
    });
    expect(screen.queryByText(/hello/)).toBeNull();
  });

  it('redirects a member away from onboarding to the last-used organization', async () => {
    window.localStorage.setItem(STORAGE_KEYS.lastOrg, 'globex');
    renderWithApi(
      <SessionGate mode="no-member">
        <Probe />
      </SessionGate>,
      {
        'GET /v1/session': {
          body: makeSession([
            { slug: 'acme', role: 'owner' },
            { slug: 'globex', role: 'viewer' },
          ]),
        },
      },
    );
    await waitFor(() => {
      expect(router.replace).toHaveBeenCalledWith('/o/globex');
    });
  });

  it('shows an error with the request ID and a Retry that refetches when the API fails', async () => {
    let attempts = 0;
    renderWithApi(
      <SessionGate>
        <Probe />
      </SessionGate>,
      {
        'GET /v1/session': () => {
          attempts += 1;
          return attempts === 1 ? { status: 500, body: errorBody('INTERNAL') } : { body: makeSession() };
        },
      },
    );
    expect(await screen.findByText('Server error')).toBeTruthy();
    expect(screen.getByText(REQUEST_ID)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('hello Alice')).toBeTruthy();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('shows the network error without a request ID when the API is down', async () => {
    renderWithApi(
      <SessionGate>
        <Probe />
      </SessionGate>,
      {},
    );
    expect(await screen.findByText('Cannot reach the server')).toBeTruthy();
    expect(screen.queryByText(/Request ID/)).toBeNull();
  });
});
