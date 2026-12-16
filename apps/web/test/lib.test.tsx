import { ApiError } from '@cloudforge/api-client';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ErrorState } from '../src/components/ui/error-state';
import { relativeTime, Timestamp } from '../src/components/ui/timestamp';
import { TooltipProvider } from '../src/components/ui/tooltip';
import { describeError, isUnauthenticated, shouldRetry } from '../src/lib/errors';
import { NAV_ITEMS, pickOrgSlug, resolveOrg, safeReturnTo, visibleNavItems } from '../src/lib/org-context';
import { qk } from '../src/lib/query-keys';
import { CSRF, errorBody, makeSession, REQUEST_ID, renderWithApi } from './test-utils';

const api = (status: number, code: string) =>
  new ApiError({ status, code, message: 'm', requestId: REQUEST_ID });

describe('describeError', () => {
  it.each([
    [api(0, 'NETWORK'), 'network', true],
    [api(401, 'UNAUTHENTICATED'), 'unauthenticated', false],
    [api(403, 'FORBIDDEN'), 'forbidden', false],
    [api(404, 'NOT_FOUND'), 'not-found', false],
    [api(409, 'VERSION_CONFLICT'), 'conflict', false],
    [api(429, 'RATE_LIMITED'), 'rate-limited', true],
    [api(422, 'INVITATION_INVALID'), 'validation', false],
    [api(503, 'SERVICE_UNAVAILABLE'), 'server', true],
    [new Error('boom'), 'unknown', true],
  ])('classifies %o as %s (retryable: %s)', (error, kind, retryable) => {
    const view = describeError(error);
    expect(view.kind).toBe(kind);
    expect(view.retryable).toBe(retryable);
  });

  it('keeps the request ID and never exposes raw error text of unknown errors', () => {
    expect(describeError(api(500, 'INTERNAL')).requestId).toBe(REQUEST_ID);
    expect(describeError(new Error('secret stack detail')).message).not.toContain('secret');
  });

  it('retries only server errors, twice at most', () => {
    expect(shouldRetry(0, api(500, 'INTERNAL'))).toBe(true);
    expect(shouldRetry(1, api(500, 'INTERNAL'))).toBe(true);
    expect(shouldRetry(2, api(500, 'INTERNAL'))).toBe(false);
    expect(shouldRetry(0, api(404, 'NOT_FOUND'))).toBe(false);
    expect(shouldRetry(0, api(0, 'NETWORK'))).toBe(false);
    expect(isUnauthenticated(api(401, 'UNAUTHENTICATED'))).toBe(true);
    expect(isUnauthenticated(api(403, 'FORBIDDEN'))).toBe(false);
  });
});

describe('organization helpers', () => {
  const session = makeSession([
    { slug: 'acme', name: 'Acme', role: 'owner' },
    { slug: 'globex', name: 'Globex', role: 'viewer' },
  ]);

  it('resolves a slug to the organization and role, or null', () => {
    expect(resolveOrg(session, 'globex')).toMatchObject({ slug: 'globex', name: 'Globex', role: 'viewer' });
    expect(resolveOrg(session, 'nope')).toBeNull();
  });

  it('picks the last-used slug when it is still a membership, else the first', () => {
    expect(pickOrgSlug(session, 'globex')).toBe('globex');
    expect(pickOrgSlug(session, 'gone')).toBe('acme');
    expect(pickOrgSlug(makeSession([]), null)).toBeNull();
  });

  it.each([
    ['/o/acme', '/o/acme'],
    ['/o/acme?x=1', '/o/acme?x=1'],
    ['//evil.test', '/'],
    ['https://evil.test', '/'],
    ['/\\evil.test', '/'],
    ['', '/'],
    [null, '/'],
  ])('safeReturnTo(%j) is %j', (input, expected) => {
    expect(safeReturnTo(input)).toBe(expected);
  });

  it('has no Operations item and hides Audit below admin', () => {
    expect(NAV_ITEMS.map((i) => i.label)).not.toContain('Operations');
    expect(visibleNavItems('viewer').map((i) => i.label)).not.toContain('Audit');
    expect(visibleNavItems('admin').map((i) => i.label)).toContain('Audit');
  });

  it('builds query keys per FRONTEND section 4', () => {
    expect(qk.session).toEqual(['session']);
    expect(qk.plan('o1', 'p1')).toEqual(['org', 'o1', 'plan', 'p1']);
    expect(qk.operationLogs('o1', 'x')).toEqual(['org', 'o1', 'operation', 'x', 'logs']);
  });
});

describe('web api session handling', () => {
  it('keeps the CSRF token in memory, sends it on unsafe calls and drops it on sign-out', async () => {
    const { api: webApi, calls } = renderWithApi(<p>x</p>, {
      'GET /v1/session': { body: makeSession() },
      'POST /v1/auth/logout': { status: 204 },
    });
    expect(webApi.csrf.get()).toBeNull();
    await webApi.fetchSession();
    expect(webApi.csrf.get()).toBe(CSRF);
    await webApi.signOut();
    expect(calls.find((c) => c.path === '/v1/auth/logout')?.headers.get('x-csrf-token')).toBe(CSRF);
    expect(webApi.csrf.get()).toBeNull();
  });

  it('drops the CSRF token even when sign-out fails', async () => {
    const { api: webApi } = renderWithApi(<p>x</p>, {
      'GET /v1/session': { body: makeSession() },
      'POST /v1/auth/logout': { status: 500, body: errorBody('INTERNAL') },
    });
    await webApi.fetchSession();
    await expect(webApi.signOut()).rejects.toBeInstanceOf(ApiError);
    expect(webApi.csrf.get()).toBeNull();
  });
});

describe('ui components', () => {
  it('formats relative times', () => {
    const now = new Date('2027-01-05T10:00:00.000Z');
    expect(relativeTime(new Date('2027-01-05T09:55:00.000Z'), now)).toBe('5 minutes ago');
    expect(relativeTime(new Date('2027-01-05T12:00:00.000Z'), now)).toBe('in 2 hours');
    expect(relativeTime(new Date('2027-01-03T10:00:00.000Z'), now)).toBe('2 days ago');
  });

  it('renders a <time> element with the ISO value', () => {
    renderWithApi(
      <TooltipProvider>
        <Timestamp value="2027-01-05T09:55:00.000Z" now={new Date('2027-01-05T10:00:00.000Z')} />
      </TooltipProvider>,
      {},
    );
    const time = screen.getByText('5 minutes ago');
    expect(time.tagName).toBe('TIME');
    expect(time.getAttribute('datetime')).toBe('2027-01-05T09:55:00.000Z');
  });

  it('shows the request ID in ErrorState and copies it', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    const user = userEvent.setup();
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderWithApi(<ErrorState title="Server error" message="Try later" requestId={REQUEST_ID} />, {});
    expect(screen.getByRole('alert')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /Copy request ID/ }));
    expect(writeText).toHaveBeenCalledWith(REQUEST_ID);
    expect(await screen.findByText('Copied')).toBeTruthy();
  });

  it('omits Retry when no handler is given', () => {
    renderWithApi(<ErrorState title="Denied" message="No." />, {});
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });
});
