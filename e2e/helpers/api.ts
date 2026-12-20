import { request } from '@playwright/test';
import type { APIRequestContext } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { API_URL, USERS, WEB_URL } from './env.js';
import type { UserName } from './env.js';

export type Reply = { status: number; body: unknown; etag: string | null };

/**
 * A signed-in API client for setup steps that are not under test, and for checking that the API refuses what
 * the UI hides. It keeps its own cookies and sends the CSRF token and the web origin like the browser does.
 * `{org}` in a path is replaced by `/v1/orgs/<orgId>`.
 */
export type Api = {
  orgId: string;
  get(path: string): Promise<Reply>;
  send(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Reply>;
  dispose(): Promise<void>;
};

export async function apiAs(user: UserName, orgSlug = 'acme'): Promise<Api> {
  const ctx: APIRequestContext = await request.newContext({
    baseURL: API_URL,
    extraHTTPHeaders: { Origin: WEB_URL, Accept: 'application/json' },
  });
  const login = await ctx.post('/v1/auth/dev-login', { data: { email: USERS[user] } });
  if (login.status() !== 200) throw new Error(`dev login of ${user} failed with ${String(login.status())}`);
  const session = (await login.json()) as {
    csrfToken: string;
    memberships: { organization: { id: string; slug: string } }[];
  };
  const membership = session.memberships.find((m) => m.organization.slug === orgSlug);
  if (membership === undefined) throw new Error(`${user} is not a member of ${orgSlug}`);
  const orgId = membership.organization.id;
  const expand = (path: string) => path.replace('{org}', `/v1/orgs/${orgId}`);
  const parse = async (res: {
    status(): number;
    text(): Promise<string>;
    headers(): Record<string, string>;
  }) => {
    const text = await res.text();
    return {
      status: res.status(),
      body: text === '' ? null : (JSON.parse(text) as unknown),
      etag: res.headers().etag ?? null,
    };
  };
  return {
    orgId,
    get: async (path) => parse(await ctx.get(expand(path))),
    send: async (method, path, body, headers = {}) => {
      const url = expand(path);
      // Only routes declared idempotent read the key; the others ignore it.
      const idempotent = method === 'POST' || method === 'DELETE';
      return parse(
        await ctx.fetch(url, {
          method,
          headers: {
            'X-CSRF-Token': session.csrfToken,
            ...(idempotent ? { 'Idempotency-Key': randomUUID() } : {}),
            ...headers,
          },
          ...(body === undefined ? {} : { data: body }),
        }),
      );
    },
    dispose: () => ctx.dispose(),
  };
}

/** A short unique suffix, so names created by one run never clash with another. */
export function unique(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 6)}`;
}

/** Throws with the status and error code when a setup call did not answer as expected. */
export function expectStatus(reply: Reply, status: number, what: string): void {
  if (reply.status !== status) {
    const code = (reply.body as { error?: { code?: string } } | null)?.error?.code ?? '';
    throw new Error(`${what}: expected ${String(status)}, got ${String(reply.status)} ${code}`);
  }
}
