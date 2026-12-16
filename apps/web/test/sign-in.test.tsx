import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SignInPage from '../src/app/sign-in/page';
import { resetNavigation, router, setLocation } from './navigation-mock';
import { CSRF, errorBody, makeMeta, makeSession, renderWithApi, REQUEST_ID } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

const signedOut = { status: 401, body: errorBody('UNAUTHENTICATED') };

beforeEach(() => {
  resetNavigation();
});

describe('S-01 sign in', () => {
  it('shows the title and the dev login form when /v1/meta says devLogin is on', async () => {
    renderWithApi(<SignInPage />, {
      'GET /v1/meta': { body: makeMeta({ devLogin: true }) },
      'GET /v1/session': signedOut,
    });
    expect(await screen.findByRole('heading', { name: 'Sign in to CloudForge' })).toBeTruthy();
    expect(await screen.findByRole('heading', { name: 'Dev login' })).toBeTruthy();
    const select = screen.getByLabelText('Email');
    const options = Array.from(select.querySelectorAll('option')).map((o) => o.value);
    expect(options).toEqual([
      'alice@acme.test',
      'bob@acme.test',
      'carol@acme.test',
      'dave@acme.test',
      'eve@globex.test',
    ]);
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
  });

  it('hides dev login when features.devLogin is false', async () => {
    renderWithApi(<SignInPage />, {
      'GET /v1/meta': { body: makeMeta({ devLogin: false, githubApp: true }) },
      'GET /v1/session': signedOut,
    });
    expect(await screen.findByText('Continue with GitHub')).toBeTruthy();
    expect(screen.queryByText('Dev login')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
  });

  it('shows the GitHub button only when features.githubApp is true, linking to the API', async () => {
    const first = renderWithApi(<SignInPage />, {
      'GET /v1/meta': { body: makeMeta({ githubApp: true }) },
      'GET /v1/session': signedOut,
    });
    const link = await screen.findByRole('link', { name: 'Continue with GitHub' });
    expect(link.getAttribute('href')).toBe('http://api.test/v1/auth/github/start?returnTo=%2F');
    first.unmount();
    renderWithApi(<SignInPage />, {
      'GET /v1/meta': { body: makeMeta({ githubApp: false }) },
      'GET /v1/session': signedOut,
    });
    await screen.findByRole('heading', { name: 'Dev login' });
    expect(screen.queryByText('Continue with GitHub')).toBeNull();
  });

  it('tells the user when no sign-in method is enabled', async () => {
    renderWithApi(<SignInPage />, {
      'GET /v1/meta': { body: makeMeta({ devLogin: false, githubApp: false }) },
      'GET /v1/session': signedOut,
    });
    expect(await screen.findByText('No sign-in method is enabled')).toBeTruthy();
  });

  it.each([
    ['state_invalid', 'Sign-in failed: the sign-in request could not be verified. Try again.'],
    ['github_unavailable', 'Sign-in failed: GitHub is unavailable. Try again.'],
    ['github_not_configured', 'Sign-in failed: GitHub sign-in is not configured. Try again.'],
    ['something_else', 'Sign-in failed: an unknown error occurred. Try again.'],
  ])('shows a banner for ?error=%s', async (code, text) => {
    setLocation('/sign-in', `?error=${code}`);
    renderWithApi(<SignInPage />, { 'GET /v1/meta': { body: makeMeta() }, 'GET /v1/session': signedOut });
    expect(await screen.findByText(text)).toBeTruthy();
  });

  it('signs in with the chosen user, sends no CSRF token yet, and goes to returnTo', async () => {
    setLocation('/sign-in', '?returnTo=%2Fo%2Facme');
    const { calls } = renderWithApi(<SignInPage />, {
      'GET /v1/meta': { body: makeMeta() },
      'GET /v1/session': signedOut,
      'POST /v1/auth/dev-login': { body: makeSession() },
    });
    await userEvent.selectOptions(await screen.findByLabelText('Email'), 'eve@globex.test');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => {
      expect(router.replace).toHaveBeenCalledWith('/o/acme');
    });
    const login = calls.find((c) => c.path === '/v1/auth/dev-login');
    expect(login?.body).toEqual({ email: 'eve@globex.test' });
    expect(login?.headers.has('x-csrf-token')).toBe(false);
    expect(CSRF).toBeTruthy();
  });

  it('ignores an unsafe returnTo and goes to /', async () => {
    setLocation('/sign-in', '?returnTo=%2F%2Fevil.test');
    renderWithApi(<SignInPage />, {
      'GET /v1/meta': { body: makeMeta() },
      'GET /v1/session': signedOut,
      'POST /v1/auth/dev-login': { body: makeSession() },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
    await waitFor(() => {
      expect(router.replace).toHaveBeenCalledWith('/');
    });
  });

  it('shows the API error and its request ID when sign-in fails', async () => {
    renderWithApi(<SignInPage />, {
      'GET /v1/meta': { body: makeMeta() },
      'GET /v1/session': signedOut,
      'POST /v1/auth/dev-login': { status: 404, body: errorBody('NOT_FOUND', 'No such user.') },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('No such user.')).toBeTruthy();
    expect(screen.getByText(REQUEST_ID)).toBeTruthy();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('shows a retryable error with the request ID when /v1/meta fails', async () => {
    renderWithApi(<SignInPage />, {
      'GET /v1/meta': { status: 503, body: errorBody('SERVICE_UNAVAILABLE') },
      'GET /v1/session': signedOut,
    });
    expect(await screen.findByText('Server error')).toBeTruthy();
    expect(screen.getByText(REQUEST_ID)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('sends a signed-in visitor on to returnTo', async () => {
    renderWithApi(<SignInPage />, {
      'GET /v1/meta': { body: makeMeta() },
      'GET /v1/session': { body: makeSession() },
    });
    await waitFor(() => {
      expect(router.replace).toHaveBeenCalledWith('/');
    });
  });
});
