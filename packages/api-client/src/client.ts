import {
  ApiKeyDtoSchema,
  AuditEventDtoSchema,
  CreateApiKeyResponseSchema,
  CreateInvitationResponseSchema,
  InvitationDtoSchema,
  MemberDtoSchema,
  MetaDtoSchema,
  OrgPolicyDtoSchema,
  OrganizationDtoSchema,
  SecretDtoSchema,
  SessionDtoSchema,
  TargetDtoSchema,
  pageSchema,
} from '@cloudforge/contracts';
import type {
  ApiKeyDto,
  AuditEventDto,
  CreateApiKeyRequest,
  CreateApiKeyResponse,
  CreateInvitationRequest,
  CreateInvitationResponse,
  CreateTargetRequest,
  InvitationDto,
  MemberDto,
  MetaDto,
  OrgPolicyDto,
  OrgPolicySettings,
  OrganizationDto,
  SecretDto,
  SessionDto,
  TargetDto,
  UpdateTargetRequest,
} from '@cloudforge/contracts';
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

/** Filters and paging of `listAuditEvents` (all optional). */
export type AuditQuery = {
  action?: string | undefined;
  actorId?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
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

  async function typedWithEtag<S extends z.ZodType>(
    schema: S,
    method: string,
    path: string,
    opts?: RequestOptions,
  ): Promise<{ data: z.infer<S>; etag: string | null }> {
    const { data, headers } = await request<unknown>(method, path, opts);
    const result = schema.safeParse(data);
    if (!result.success) throw invalidResponseError(headers.get('x-request-id'));
    return { data: result.data, etag: headers.get('etag') };
  }

  const org = (orgId: string) => `/v1/orgs/${encodeURIComponent(orgId)}`;
  const part = encodeURIComponent;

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
    // Organization administration (API section 6). Secrets returned once (API key, invitation link)
    // are plain return values: this client never stores them.
    getOrganization: (orgId: string): Promise<OrganizationDto> =>
      typed(OrganizationDtoSchema, 'GET', org(orgId)),
    updateOrganization: (orgId: string, body: { name: string }): Promise<OrganizationDto> =>
      typed(OrganizationDtoSchema, 'PATCH', org(orgId), { body }),

    listMembers: (orgId: string): Promise<MemberDto[]> =>
      typed(z.array(MemberDtoSchema), 'GET', `${org(orgId)}/members`),
    updateMemberRole: (
      orgId: string,
      userId: string,
      body: { role: MemberDto['role'] },
    ): Promise<MemberDto> =>
      typed(MemberDtoSchema, 'PATCH', `${org(orgId)}/members/${part(userId)}`, { body }),
    async removeMember(orgId: string, userId: string): Promise<void> {
      await request<undefined>('DELETE', `${org(orgId)}/members/${part(userId)}`);
    },

    createInvitation: (orgId: string, body: CreateInvitationRequest): Promise<CreateInvitationResponse> =>
      typed(CreateInvitationResponseSchema, 'POST', `${org(orgId)}/invitations`, { body, idempotent: true }),
    listInvitations: (orgId: string): Promise<InvitationDto[]> =>
      typed(z.array(InvitationDtoSchema), 'GET', `${org(orgId)}/invitations`),
    async revokeInvitation(orgId: string, invitationId: string): Promise<void> {
      await request<undefined>('DELETE', `${org(orgId)}/invitations/${part(invitationId)}`);
    },

    listApiKeys: (orgId: string): Promise<ApiKeyDto[]> =>
      typed(z.array(ApiKeyDtoSchema), 'GET', `${org(orgId)}/api-keys`),
    createApiKey: (orgId: string, body: CreateApiKeyRequest): Promise<CreateApiKeyResponse> =>
      typed(CreateApiKeyResponseSchema, 'POST', `${org(orgId)}/api-keys`, { body, idempotent: true }),
    async revokeApiKey(orgId: string, keyId: string): Promise<void> {
      await request<undefined>('DELETE', `${org(orgId)}/api-keys/${part(keyId)}`);
    },

    /** The policy and its ETag (`"<version>"`), to send back as `If-Match`. */
    async getOrgPolicy(orgId: string): Promise<{ policy: OrgPolicyDto; etag: string }> {
      const { data, etag } = await typedWithEtag(OrgPolicyDtoSchema, 'GET', `${org(orgId)}/policy`);
      return { policy: data, etag: etag ?? `"${String(data.version)}"` };
    },
    async updateOrgPolicy(
      orgId: string,
      settings: OrgPolicySettings,
      ifMatch: string,
    ): Promise<{ policy: OrgPolicyDto; etag: string }> {
      const { data, etag } = await typedWithEtag(OrgPolicyDtoSchema, 'PUT', `${org(orgId)}/policy`, {
        body: { settings },
        ifMatch,
      });
      return { policy: data, etag: etag ?? `"${String(data.version)}"` };
    },

    listTargets: (orgId: string): Promise<TargetDto[]> =>
      typed(z.array(TargetDtoSchema), 'GET', `${org(orgId)}/targets`),
    createTarget: (orgId: string, body: CreateTargetRequest): Promise<TargetDto> =>
      typed(TargetDtoSchema, 'POST', `${org(orgId)}/targets`, { body, idempotent: true }),
    /** `ifMatch` is the target's ETag, `"<configVersion>"`. */
    updateTarget: (
      orgId: string,
      targetId: string,
      body: UpdateTargetRequest,
      ifMatch: string,
    ): Promise<TargetDto> =>
      typed(TargetDtoSchema, 'PATCH', `${org(orgId)}/targets/${part(targetId)}`, { body, ifMatch }),

    listSecrets: (orgId: string): Promise<SecretDto[]> =>
      typed(z.array(SecretDtoSchema), 'GET', `${org(orgId)}/secrets`),
    /** The value goes only into the request body (never a URL) and is not returned. */
    putSecret: (orgId: string, name: string, value: string): Promise<SecretDto> =>
      typed(SecretDtoSchema, 'PUT', `${org(orgId)}/secrets/${part(name)}`, { body: { value } }),
    async deleteSecret(orgId: string, name: string): Promise<void> {
      await request<undefined>('DELETE', `${org(orgId)}/secrets/${part(name)}`);
    },

    listAuditEvents: (
      orgId: string,
      query: AuditQuery = {},
    ): Promise<{ items: AuditEventDto[]; nextCursor: string | null }> =>
      typed(pageSchema(AuditEventDtoSchema), 'GET', `${org(orgId)}/audit-events`, {
        query: {
          action: query.action,
          actorId: query.actorId,
          from: query.from,
          to: query.to,
          cursor: query.cursor,
          limit: query.limit === undefined ? undefined : String(query.limit),
        },
      }),

    /** URL that starts GitHub sign-in. The browser navigates to it; the API answers with a redirect. */
    githubLoginUrl(returnTo: string): string {
      return buildUrl(o.baseUrl, '/v1/auth/github/start', { returnTo });
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
