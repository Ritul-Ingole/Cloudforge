import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import OnboardingPage from '../src/app/onboarding/page';
import { slugify } from '../src/lib/org-context';
import { resetNavigation, router } from './navigation-mock';
import { CSRF, errorBody, makeSession, renderWithApi } from './test-utils';

vi.mock('next/navigation', () => import('./navigation-mock'));

const orgDto = {
  id: '0193f6a2-0000-7000-8000-0000000000b1',
  slug: 'my-team',
  name: 'My Team',
  role: 'owner',
  createdAt: '2027-01-05T10:22:31.123Z',
};

beforeEach(() => {
  resetNavigation();
});

describe('slugify', () => {
  it.each([
    ['My Team', 'my-team'],
    ['  Acme   Inc.  ', 'acme-inc'],
    ['Ünï-code & Co', 'n-code-co'],
    ['a'.repeat(60), 'a'.repeat(40)],
    ['---', ''],
  ])('turns %j into %j', (input, expected) => {
    expect(slugify(input)).toBe(expected);
  });
});

describe('S-02 onboarding', () => {
  it('generates the slug from the name until the user edits the slug', async () => {
    renderWithApi(<OnboardingPage />, { 'GET /v1/session': { body: makeSession([]) } });
    const name = await screen.findByLabelText('Organization name');
    const slug = screen.getByLabelText<HTMLInputElement>('Slug');
    await userEvent.type(name, 'My Team');
    expect(slug.value).toBe('my-team');
    await userEvent.clear(slug);
    await userEvent.type(slug, 'custom-slug');
    await userEvent.type(name, ' Two');
    expect(slug.value).toBe('custom-slug');
    expect(screen.getByText(/3 to 40 characters/)).toBeTruthy();
    expect(screen.getByText('Have an invitation? Open the invitation link you received.')).toBeTruthy();
  });

  it('shows an error summary with links to the invalid fields and does not call the API', async () => {
    const { calls } = renderWithApi(<OnboardingPage />, { 'GET /v1/session': { body: makeSession([]) } });
    await userEvent.click(await screen.findByRole('button', { name: 'Create organization' }));
    const summary = await screen.findByRole('alert');
    expect(summary.textContent).toContain('Enter a name of 1 to 100 characters.');
    expect(screen.getAllByRole('link', { name: /Enter a name|Use 3 to 40/ })).toHaveLength(2);
    expect(document.activeElement).toBe(summary.parentElement);
    expect(screen.getByLabelText('Slug').getAttribute('aria-invalid')).toBe('true');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('creates the organization with the CSRF token and an idempotency key, then opens it', async () => {
    const session = makeSession([]);
    let sessionCalls = 0;
    const { calls } = renderWithApi(<OnboardingPage />, {
      'GET /v1/session': () => {
        sessionCalls += 1;
        return {
          body:
            sessionCalls === 1 ? session : makeSession([{ slug: 'my-team', name: 'My Team', role: 'owner' }]),
        };
      },
      'POST /v1/orgs': { status: 201, body: orgDto },
    });
    await userEvent.type(await screen.findByLabelText('Organization name'), 'My Team');
    await userEvent.click(screen.getByRole('button', { name: 'Create organization' }));
    await waitFor(() => {
      expect(router.push).toHaveBeenCalledWith('/o/my-team');
    });
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.body).toEqual({ name: 'My Team', slug: 'my-team' });
    expect(post?.headers.get('x-csrf-token')).toBe(CSRF);
    expect(post?.headers.get('idempotency-key')).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('shows "slug already taken" on the slug field for 409', async () => {
    renderWithApi(<OnboardingPage />, {
      'GET /v1/session': { body: makeSession([]) },
      'POST /v1/orgs': { status: 409, body: errorBody('CONFLICT', 'The slug is already taken.') },
    });
    await userEvent.type(await screen.findByLabelText('Organization name'), 'Taken Org');
    await userEvent.click(screen.getByRole('button', { name: 'Create organization' }));
    expect((await screen.findAllByText(/This slug is already taken/)).length).toBeGreaterThan(0);
    expect(router.push).not.toHaveBeenCalled();
  });

  it('shows other API errors with the request ID', async () => {
    renderWithApi(<OnboardingPage />, {
      'GET /v1/session': { body: makeSession([]) },
      'POST /v1/orgs': { status: 500, body: errorBody('INTERNAL') },
    });
    await userEvent.type(await screen.findByLabelText('Organization name'), 'Whatever');
    await userEvent.click(screen.getByRole('button', { name: 'Create organization' }));
    expect(await screen.findByText('Server error')).toBeTruthy();
    expect(screen.getByText(/0193f6a2-7c1e-7b11-9d7e-aaaaaaaaaaaa/)).toBeTruthy();
  });

  it('redirects a user who already has an organization', async () => {
    renderWithApi(<OnboardingPage />, { 'GET /v1/session': { body: makeSession() } });
    await waitFor(() => {
      expect(router.replace).toHaveBeenCalledWith('/o/acme');
    });
  });
});
