import { MetaDtoSchema, OrganizationDtoSchema, SessionDtoSchema } from '@cloudforge/contracts';
import type { MetaDto, OrganizationDto, SessionDto } from '@cloudforge/contracts';
import { z } from 'zod';
import { errorFromResponse, invalidResponseError, networkError } from './errors.js';
import { newIdempotencyKey } from './idempotency.js';

export type ApiClientOptions = {
  baseUrl: string;
  getCsrfToken: () => string | null;
  fetchImpl?: typeof fetch;
};

export type RequestOptions = {
  body?: unknown;
  /** Send a fresh `Idempotency-Key` (endpoints marked (I) in the API spec). */
  idempotent?: boolean;
  ifMatch?: string;
  query?: Record<string, string | string[] | undefined>;
};

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function buildUrl(baseUrl: string, path: string, query: RequestOptions['query']): string {
  const url = new URL(path, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(key, item);
  }
  return url.toString();
}

/**
 * Typed fetch client. It always sends cookies (`credentials: 'include'`), adds `X-CSRF-Token` on
 * unsafe methods, and turns every failure into an {@link ApiError}. No token is stored here: the
 * CSRF token is read through `getCsrfToken` on each call.
 *
 * @see docs/specs/FRONTEND.md#4-data-layer
 */
export function createApiClient(o: ApiClientOptions) {
  const doFetch = o.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));

  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- CF-025: `request<T>` is the signature mandated by the task contract (section 5)
  async function request<T>(
    method: string,
    path: string,
    opts: RequestOptions = {},
  ): Promise<{ data: T; headers: Headers }> {
    const verb = method.toUpperCase();
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (!SAFE_METHODS.has(verb)) {
      const csrf = o.getCsrfToken();
      if (csrf !== null) headers['X-CSRF-Token'] = csrf;
    }
    if (opts.idempotent === true) headers['Idempotency-Key'] = newIdempotencyKey();
    if (opts.ifMatch !== undefined) headers['If-Match'] = opts.ifMatch;

    let res: Response;
    try {
      res = await doFetch(buildUrl(o.baseUrl, path, opts.query), {
        method: verb,
        headers,
        credentials: 'include',
        ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
      });
    } catch {
      throw networkError();
    }

    const text = await res.text().catch(() => '');
    let parsed: unknown = null;
    if (text !== '') {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    if (!res.ok) throw errorFromResponse(res.status, parsed, res.headers);
    return { data: parsed as T, headers: res.headers };
  }

  async function typed<S extends z.ZodType>(
    schema: S,
    method: string,
    path: string,
    opts?: RequestOptions,
  ): Promise<z.infer<S>> {
    const { data, headers } = await request<unknown>(method, path, opts);
    const result = schema.safeParse(data);
    if (!result.success) throw invalidResponseError(headers.get('x-request-id'));
    return result.data;
  }

  return {
    request,
    getMeta: (): Promise<MetaDto> => typed(MetaDtoSchema, 'GET', '/v1/meta'),
    getSession: (): Promise<SessionDto> => typed(SessionDtoSchema, 'GET', '/v1/session'),
    devLogin: (body: { email: string }): Promise<SessionDto> =>
      typed(SessionDtoSchema, 'POST', '/v1/auth/dev-login', { body }),
    async logout(): Promise<void> {
      await request<undefined>('POST', '/v1/auth/logout');
    },
    listMyOrganizations: (): Promise<OrganizationDto[]> =>
      typed(z.array(OrganizationDtoSchema), 'GET', '/v1/orgs'),
    createOrganization: (b: { name: string; slug: string }): Promise<OrganizationDto> =>
      typed(OrganizationDtoSchema, 'POST', '/v1/orgs', { body: b, idempotent: true }),
    acceptInvitation: (b: { token: string }): Promise<OrganizationDto> =>
      typed(OrganizationDtoSchema, 'POST', '/v1/invitations/accept', { body: b }),
    /** URL that starts GitHub sign-in. The browser navigates to it; the API answers with a redirect. */
    githubLoginUrl(returnTo: string): string {
      return buildUrl(o.baseUrl, '/v1/auth/github/start', { returnTo });
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
