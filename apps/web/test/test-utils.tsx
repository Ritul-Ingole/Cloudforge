import type { SessionDto } from '@cloudforge/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { LiveRegionProvider } from '../src/components/shell/live-region';
import { ToastProvider } from '../src/components/ui/toast';
import { TooltipProvider } from '../src/components/ui/tooltip';
import { ApiContext, createWebApi } from '../src/lib/api';
import type { WebApi } from '../src/lib/api';

export const REQUEST_ID = '0193f6a2-7c1e-7b11-9d7e-aaaaaaaaaaaa';
export const CSRF = 'csrf-token-for-tests';

type Role = SessionDto['memberships'][number]['role'];

export function makeSession(
  memberships: { slug: string; name?: string; role: Role }[] = [
    { slug: 'acme', name: 'Acme Inc', role: 'owner' },
  ],
): SessionDto {
  return {
    user: {
      id: '0193f6a2-0000-7000-8000-000000000001',
      displayName: 'Alice',
      githubLogin: null,
      email: 'alice@acme.test',
      avatarUrl: null,
    },
    csrfToken: CSRF,
    expiresAt: '2027-01-12T10:00:00.000Z',
    memberships: memberships.map((m, index) => ({
      organization: {
        id: `0193f6a2-0000-7000-8000-0000000000a${String(index)}`,
        slug: m.slug,
        name: m.name ?? m.slug,
      },
      role: m.role,
    })),
  };
}

export function makeMeta(features: Partial<{ githubApp: boolean; devLogin: boolean }> = {}) {
  return {
    version: '0.0.0',
    commit: 'dev',
    features: {
      aiProvider: 'mock',
      githubApp: features.githubApp ?? false,
      fixtures: true,
      devLogin: features.devLogin ?? true,
      targetKinds: ['simulated'],
    },
  };
}

export type Reply = { status?: number; body?: unknown };
type Route = Reply | ((call: Call) => Reply | Promise<Reply>);
export type Call = {
  method: string;
  path: string;
  search: string;
  headers: Headers;
  body: unknown;
  signal: AbortSignal | null;
};

/** A fetch that answers by "METHOD /path". Unknown routes fail the test with a clear message. */
export function routedFetch(routes: Record<string, Route>) {
  const calls: Call[] = [];
  const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const method = (init?.method ?? 'GET').toUpperCase();
    const call: Call = {
      method,
      path: url.pathname,
      search: url.search,
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
      signal: init?.signal ?? null,
    };
    calls.push(call);
    const route = routes[`${method} ${url.pathname}`];
    if (route === undefined) return Promise.reject(new Error(`unexpected request ${method} ${url.pathname}`));
    return Promise.resolve(typeof route === 'function' ? route(call) : route).then((reply) => {
      const status = reply.status ?? 200;
      return status === 204 || reply.body === undefined
        ? new Response(null, { status })
        : new Response(JSON.stringify(reply.body), {
            status,
            headers: { 'Content-Type': 'application/json' },
          });
    });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

export function errorBody(code: string, message = 'Failed.') {
  return { error: { code, message, requestId: REQUEST_ID } };
}

export function renderWithApi(ui: ReactElement, routes: Parameters<typeof routedFetch>[0]) {
  const fetched = routedFetch(routes);
  const api: WebApi = createWebApi('http://api.test', fetched.fetchImpl);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <ApiContext.Provider value={api}>
        <TooltipProvider>
          <LiveRegionProvider>
            <ToastProvider>{ui}</ToastProvider>
          </LiveRegionProvider>
        </TooltipProvider>
      </ApiContext.Provider>
    </QueryClientProvider>,
  );
  return { ...view, api, queryClient, calls: fetched.calls };
}

/** A promise you resolve by hand, to hold a server answer back and check the UI waits for it. */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
