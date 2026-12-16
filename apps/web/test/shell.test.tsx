import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Component } from 'react';
import type { ReactNode } from 'react';
import { ThemeProvider } from 'next-themes';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from '../src/components/shell/app-shell';
import { SessionGate } from '../src/components/shell/session-gate';
import { SkipLink } from '../src/components/shell/skip-link';
import { ThemeToggle } from '../src/components/shell/theme-toggle';
import { NotFoundSignal, resetNavigation, router, setLocation } from './navigation-mock';
import { CSRF, errorBody, makeSession, renderWithApi } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

type Role = 'owner' | 'admin' | 'developer' | 'viewer';

function Shell({ slug = 'acme' }: { slug?: string }) {
  return (
    <SessionGate mode="member">
      <SkipLink />
      <AppShell slug={slug}>
        <h1>Page body</h1>
      </AppShell>
    </SessionGate>
  );
}

function renderShell(role: Role, slug = 'acme', extra: Parameters<typeof renderWithApi>[1] = {}) {
  return renderWithApi(<Shell slug={slug} />, {
    'GET /v1/session': {
      body: makeSession([
        { slug: 'acme', name: 'Acme Inc', role },
        { slug: 'globex', name: 'Globex', role: 'viewer' },
      ]),
    },
    ...extra,
  });
}

class Boundary extends Component<{ children: ReactNode }, { error: unknown }> {
  override state = { error: null as unknown };
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  override render() {
    return this.state.error === null ? (
      this.props.children
    ) : (
      <p>caught {(this.state.error as Error).message}</p>
    );
  }
}

beforeEach(() => {
  resetNavigation();
  setLocation('/o/acme');
});

describe('app shell navigation', () => {
  it.each<[Role, boolean]>([
    ['owner', true],
    ['admin', true],
    ['developer', false],
    ['viewer', false],
  ])('shows Audit for %s: %s', async (role, shown) => {
    renderShell(role);
    const nav = await screen.findByRole('navigation', { name: 'Primary' });
    const labels = within(nav)
      .getAllByRole('link')
      .map((a) => a.textContent);
    expect(labels).toEqual(
      shown
        ? ['Overview', 'Projects', 'Environments', 'Audit', 'Settings', 'Integrations']
        : ['Overview', 'Projects', 'Environments', 'Settings', 'Integrations'],
    );
    expect(labels).not.toContain('Operations');
  });

  it('marks the current page with aria-current', async () => {
    renderShell('owner');
    const nav = await screen.findByRole('navigation', { name: 'Primary' });
    expect(within(nav).getByRole('link', { name: 'Overview' }).getAttribute('aria-current')).toBe('page');
    expect(within(nav).getByRole('link', { name: 'Projects' }).getAttribute('aria-current')).toBeNull();
  });
});

describe('app shell accessibility', () => {
  it('has the banner, navigation and main landmarks and a polite live region', async () => {
    renderShell('owner');
    await screen.findByRole('navigation', { name: 'Primary' });
    expect(screen.getByRole('banner')).toBeTruthy();
    expect(screen.getByRole('main').getAttribute('id')).toBe('main-content');
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toBeTruthy();
    expect(document.querySelectorAll('[aria-live="polite"]')).toHaveLength(1);
  });

  it('makes the skip link the first tab stop and it targets the main region', async () => {
    renderShell('viewer');
    await screen.findByRole('navigation', { name: 'Primary' });
    await userEvent.tab();
    const skip = screen.getByRole('link', { name: 'Skip to content' });
    expect(document.activeElement).toBe(skip);
    expect(skip.getAttribute('href')).toBe('#main-content');
    expect(document.getElementById('main-content')).toBe(screen.getByRole('main'));
  });

  it('can reach every top bar control with the keyboard', async () => {
    renderShell('owner');
    await screen.findByRole('navigation', { name: 'Primary' });
    const names = [
      'Organization: Acme Inc. Switch organization',
      'Switch to dark theme',
      'User menu for Alice',
    ];
    for (const name of names) {
      const control = screen.getByRole('button', { name });
      control.focus();
      expect(document.activeElement).toBe(control);
    }
  });
});

describe('organization switcher and user menu', () => {
  it('lists the memberships with roles and links to each organization', async () => {
    renderShell('owner');
    await userEvent.click(await screen.findByRole('button', { name: /Switch organization/ }));
    const menu = await screen.findByRole('menu');
    expect(
      within(menu)
        .getByRole('menuitem', { name: /Acme Inc.*owner/ })
        .getAttribute('href'),
    ).toBe('/o/acme');
    expect(
      within(menu)
        .getByRole('menuitem', { name: /Globex.*viewer/ })
        .getAttribute('href'),
    ).toBe('/o/globex');
  });

  it('signs out with the CSRF token, clears the cache and goes to sign-in', async () => {
    const { calls, queryClient } = renderShell('owner', 'acme', { 'POST /v1/auth/logout': { status: 204 } });
    await userEvent.click(await screen.findByRole('button', { name: 'User menu for Alice' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
    await waitFor(() => {
      expect(router.push).toHaveBeenCalledWith('/sign-in');
    });
    expect(calls.find((c) => c.path === '/v1/auth/logout')?.headers.get('x-csrf-token')).toBe(CSRF);
    expect(queryClient.getQueryData(['session'])).toBeUndefined();
  });

  it('shows an alert toast and stays signed in when sign-out fails', async () => {
    renderShell('owner', 'acme', { 'POST /v1/auth/logout': { status: 500, body: errorBody('INTERNAL') } });
    await userEvent.click(await screen.findByRole('button', { name: 'User menu for Alice' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(router.push).not.toHaveBeenCalled();
  });
});

describe('organization resolution', () => {
  it('shows the page for a known slug and remembers it', async () => {
    renderShell('owner');
    expect(await screen.findByRole('heading', { name: 'Page body' })).toBeTruthy();
    expect(window.localStorage.getItem('cf:last-org')).toBe('acme');
  });

  it('triggers the not-found page for a slug that is not a membership', async () => {
    renderWithApi(
      <Boundary>
        <Shell slug="unknown-org" />
      </Boundary>,
      { 'GET /v1/session': { body: makeSession() } },
    );
    expect(await screen.findByText('caught NEXT_NOT_FOUND')).toBeTruthy();
    expect(new NotFoundSignal().message).toBe('NEXT_NOT_FOUND');
    expect(window.localStorage.getItem('cf:last-org')).toBeNull();
  });
});

describe('theme', () => {
  it('switches the document between the light and dark class', async () => {
    window.matchMedia = (query: string) =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false,
        // next-themes still calls the legacy listener methods.
        ...Object.fromEntries(['addListener', 'removeListener'].map((name) => [name, () => undefined])),
      }) as unknown as MediaQueryList;
    renderWithApi(
      <ThemeProvider attribute="class" defaultTheme="light" enableSystem>
        <ThemeToggle />
      </ThemeProvider>,
      {},
    );
    await userEvent.click(screen.getByRole('button', { name: 'Switch to dark theme' }));
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Switch to light theme' }));
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(window.localStorage.getItem('theme')).toBe('light');
  });
});
