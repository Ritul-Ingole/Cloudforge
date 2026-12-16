/// <reference types="vite/client" />
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SignInPage from '../src/app/sign-in/page';
import { AppShell } from '../src/components/shell/app-shell';
import { SessionGate } from '../src/components/shell/session-gate';
import { STORAGE_KEYS } from '../src/lib/org-context';
import { resetNavigation, setLocation } from './navigation-mock';
import { CSRF, makeMeta, makeSession, renderWithApi } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

const sources = import.meta.glob<string>('../src/**/*.{ts,tsx}', {
  query: '?raw',
  import: 'default',
  eager: true,
});

const ALLOWED_KEYS = [STORAGE_KEYS.theme, STORAGE_KEYS.sidebar, STORAGE_KEYS.lastOrg];

beforeEach(() => {
  resetNavigation();
  setLocation('/o/acme');
});

describe('browser storage (AC-4), runtime', () => {
  it('writes only the sidebar state and last-used org, and nothing from the session', async () => {
    const session = makeSession([{ slug: 'acme', name: 'Acme Inc', role: 'owner' }]);
    renderWithApi(
      <SessionGate mode="member">
        <AppShell slug="acme">
          <p>body</p>
        </AppShell>
      </SessionGate>,
      { 'GET /v1/session': { body: session } },
    );
    await screen.findByRole('navigation', { name: 'Primary' });
    await userEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }));

    const keys = Object.keys(window.localStorage);
    expect(keys.sort()).toEqual([STORAGE_KEYS.lastOrg, STORAGE_KEYS.sidebar].sort());
    for (const key of keys) expect(ALLOWED_KEYS).toContain(key);
    expect(window.localStorage.getItem(STORAGE_KEYS.sidebar)).toBe('collapsed');
    expect(window.sessionStorage.length).toBe(0);
    expect(document.cookie).toBe('');

    const everything = JSON.stringify([
      Object.entries(window.localStorage),
      Object.entries(window.sessionStorage),
      document.cookie,
    ]);
    for (const secret of [CSRF, session.user.id, session.user.email ?? '', session.expiresAt]) {
      expect(everything).not.toContain(secret);
    }
  });

  it('writes nothing during sign-in', async () => {
    renderWithApi(<SignInPage />, {
      'GET /v1/meta': { body: makeMeta() },
      'GET /v1/session': {
        status: 401,
        body: { error: { code: 'UNAUTHENTICATED', message: 'x', requestId: CSRF } },
      },
      'POST /v1/auth/dev-login': { body: makeSession() },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
    expect(document.cookie).toBe('');
  });
});

describe('browser storage (AC-4), source scan', () => {
  const files = Object.entries(sources);

  it('finds the source files', () => {
    expect(files.length).toBeGreaterThan(30);
  });

  it('touches localStorage only in lib/org-context.ts and never uses sessionStorage, cookies or IndexedDB', () => {
    for (const [file, text] of files) {
      expect(text, file).not.toMatch(/sessionStorage|document\.cookie|indexedDB/);
      if (!file.endsWith('/lib/org-context.ts')) expect(text, file).not.toMatch(/localStorage/);
    }
  });

  it('allows exactly three storage keys', () => {
    expect(STORAGE_KEYS).toEqual({ theme: 'theme', sidebar: 'cf:sidebar', lastOrg: 'cf:last-org' });
  });

  it('never renders raw HTML and reads only NEXT_PUBLIC_API_URL from the environment', () => {
    for (const [file, text] of files) {
      expect(text, file).not.toMatch(/dangerouslySetInnerHTML/);
      for (const match of text.matchAll(/process\.env\.([A-Z_]+)/g)) {
        expect(match[1], file).toBe('NEXT_PUBLIC_API_URL');
      }
    }
  });
});
