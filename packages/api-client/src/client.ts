import {
  AiDiagnosisDtoSchema,
  AiProposalDtoSchema,
  AiUsageDtoSchema,
  AnalysisDtoSchema,
  ApiKeyDtoSchema,
  ComponentOverridesDtoSchema,
  CreateAnalysisResponseSchema,
  AuditEventDtoSchema,
  CreateApiKeyResponseSchema,
  CreateInvitationResponseSchema,
  CreateSpecResponseSchema,
  CreateWebhookSubscriptionResponseSchema,
  EnvironmentDtoSchema,
  EnvironmentEventsDtoSchema,
  FixtureDtoSchema,
  GithubAppInfoDtoSchema,
  GithubInstallLinkDtoSchema,
  GithubInstallationDtoSchema,
  GithubRepositoryCandidateDtoSchema,
  InvitationDtoSchema,
  MemberDtoSchema,
  MetaDtoSchema,
  OperationDtoSchema,
  OperationLogsResponseSchema,
  RetryOperationResponseSchema,
  RotateWebhookSecretResponseSchema,
  TestWebhookResponseSchema,
  WebhookDeliveryDtoSchema,
  WebhookSubscriptionDtoSchema,
  OrgPolicyDtoSchema,
  OrganizationDtoSchema,
  ApprovalDtoSchema,
  ApprovePlanResponseSchema,
  PlanDtoSchema,
  PlanSummaryDtoSchema,
  PreparePlanResponseSchema,
  ProjectDtoSchema,
  RefDtoSchema,
  RepositoryDtoSchema,
  ResourceDtoSchema,
  SecretDtoSchema,
  SessionDtoSchema,
  SpecDtoSchema,
  SpecRevisionDtoSchema,
  SpecValidationResultDtoSchema,
  TargetDtoSchema,
  pageSchema,
} from '@cloudforge/contracts';
import type {
  AnalysisDto,
  ApiKeyDto,
  ComponentOverridesDoc,
  ComponentOverridesDto,
  CreateAnalysisRequest,
  CreateAnalysisResponse,
  AuditEventDto,
  CreateApiKeyRequest,
  CreateWebhookSubscriptionRequest,
  CreateWebhookSubscriptionResponse,
  RotateWebhookSecretResponse,
  TestWebhookResponse,
  UpdateWebhookSubscriptionRequest,
  WebhookDeliveryDto,
  WebhookSubscriptionDto,
  CreateApiKeyResponse,
  CreateInvitationRequest,
  ConnectRepositoryRequest,
  CreateInvitationResponse,
  CreateEnvironmentRequest,
  CreatePlanRequest,
  CreateProjectRequest,
  CreateSpecRequest,
  CreateSpecResponse,
  CreateSpecRevisionRequest,
  CreateTargetRequest,
  EnvironmentDto,
  EnvironmentEventsDto,
  EnvironmentStatus,
  FixtureDto,
  GithubAppInfoDto,
  GithubInstallLinkDto,
  GithubInstallationDto,
  AiDiagnosisDto,
  AiProposalDto,
  AiUsageDto,
  CreateArchitectProposalRequest,
  GithubRepositoryCandidateDto,
  InvitationDto,
  MemberDto,
  MetaDto,
  OperationDto,
  OperationLogsResponse,
  RetryOperationResponse,
  OperationStatus,
  OperationType,
  OrgPolicyDto,
  OrgPolicySettings,
  OrganizationDto,
  ApprovalDto,
  ApprovePlanRequest,
  ApprovePlanResponse,
  PlanDto,
  PlanSummaryDto,
  PreparePlanResponse,
  ProjectDto,
  RefDto,
  RepositoryDto,
  ResourceDto,
  SecretDto,
  SessionDto,
  SpecDto,
  SpecRevisionDto,
  SpecValidationResultDto,
  TargetDto,
  UpdateProjectRequest,
  UpdateRepositoryRequest,
  UpdateTargetRequest,
  ValidateSpecRequest,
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
  /** Cancels the request; the call then rejects like a network failure, so callers check `signal.aborted`. */
  signal?: AbortSignal;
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

/** Paging and filter of `listWebhookDeliveries` (all optional). */
export type WebhookDeliveriesQuery = PageParams & {
  status?: 'pending' | 'retrying' | 'succeeded' | 'abandoned' | undefined;
};

/** Paging shared by the list endpoints of repositories, projects and GitHub. */
export type PageParams = { cursor?: string | undefined; limit?: number | undefined };

export type ProjectListQuery = PageParams & {
  repositoryId?: string | undefined;
  includeArchived?: boolean | undefined;
  sort?: 'name' | '-createdAt' | undefined;
};

export type EnvironmentListQuery = PageParams & {
  projectId?: string | undefined;
  status?: EnvironmentStatus[] | undefined;
  targetId?: string | undefined;
  q?: string | undefined;
  includeDeleted?: boolean | undefined;
  sort?: '-createdAt' | 'name' | 'expiresAt' | undefined;
};

export type OperationListQuery = PageParams & {
  environmentId?: string | undefined;
  projectId?: string | undefined;
  type?: OperationType | undefined;
  status?: OperationStatus[] | undefined;
};

/** `202` body of `applyPlan` (API section 9). */
const ApplyPlanResponseSchema = z.strictObject({ operation: OperationDtoSchema });
export type ApplyPlanResponse = z.infer<typeof ApplyPlanResponseSchema>;

/** `202` body of `deleteEnvironment` and `forceDestroyEnvironment` (API section 8); `operation` is null when deletion waits. */
const EnvironmentActionResponseSchema = z.strictObject({
  environment: EnvironmentDtoSchema,
  operation: OperationDtoSchema.nullable(),
});
export type EnvironmentActionResponse = z.infer<typeof EnvironmentActionResponseSchema>;

const ReconcileResponseSchema = z.strictObject({ operation: OperationDtoSchema });
export type ReconcileEnvironmentResponse = z.infer<typeof ReconcileResponseSchema>;

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function pageQuery(page: PageParams): Record<string, string | undefined> {
  return { cursor: page.cursor, limit: page.limit === undefined ? undefined : String(page.limit) };
}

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
        ...(opts.signal === undefined ? {} : { signal: opts.signal }),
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

    listWebhookSubscriptions: (orgId: string): Promise<WebhookSubscriptionDto[]> =>
      typed(z.array(WebhookSubscriptionDtoSchema), 'GET', `${org(orgId)}/webhook-subscriptions`),
    getWebhookSubscription: (orgId: string, subscriptionId: string): Promise<WebhookSubscriptionDto> =>
      typed(
        WebhookSubscriptionDtoSchema,
        'GET',
        `${org(orgId)}/webhook-subscriptions/${part(subscriptionId)}`,
      ),
    /** The signing secret is in this answer only. */
    createWebhookSubscription: (
      orgId: string,
      body: CreateWebhookSubscriptionRequest,
    ): Promise<CreateWebhookSubscriptionResponse> =>
      typed(CreateWebhookSubscriptionResponseSchema, 'POST', `${org(orgId)}/webhook-subscriptions`, {
        body,
        idempotent: true,
      }),
    updateWebhookSubscription: (
      orgId: string,
      subscriptionId: string,
      body: UpdateWebhookSubscriptionRequest,
    ): Promise<WebhookSubscriptionDto> =>
      typed(
        WebhookSubscriptionDtoSchema,
        'PATCH',
        `${org(orgId)}/webhook-subscriptions/${part(subscriptionId)}`,
        { body },
      ),
    async deleteWebhookSubscription(orgId: string, subscriptionId: string): Promise<void> {
      await request<undefined>('DELETE', `${org(orgId)}/webhook-subscriptions/${part(subscriptionId)}`);
    },
    rotateWebhookSecret: (orgId: string, subscriptionId: string): Promise<RotateWebhookSecretResponse> =>
      typed(
        RotateWebhookSecretResponseSchema,
        'POST',
        `${org(orgId)}/webhook-subscriptions/${part(subscriptionId)}/rotate-secret`,
      ),
    testWebhookSubscription: (orgId: string, subscriptionId: string): Promise<TestWebhookResponse> =>
      typed(
        TestWebhookResponseSchema,
        'POST',
        `${org(orgId)}/webhook-subscriptions/${part(subscriptionId)}/test`,
      ),
    listWebhookDeliveries: (
      orgId: string,
      subscriptionId: string,
      query: WebhookDeliveriesQuery = {},
    ): Promise<{ items: WebhookDeliveryDto[]; nextCursor: string | null }> =>
      typed(
        pageSchema(WebhookDeliveryDtoSchema),
        'GET',
        `${org(orgId)}/webhook-subscriptions/${part(subscriptionId)}/deliveries`,
        {
          query: {
            status: query.status,
            cursor: query.cursor,
            limit: query.limit === undefined ? undefined : String(query.limit),
          },
        },
      ),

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

    /** AI usage of the organization: requests this UTC hour, tokens and cost this UTC day, and the limits. */
    getAiUsage: (orgId: string): Promise<AiUsageDto> =>
      typed(AiUsageDtoSchema, 'GET', `${org(orgId)}/ai/usage`),

    /** `POST /ai/architect-proposals`. Nothing is saved as a spec until a spec is created from the proposal. */
    createArchitectProposal: (
      orgId: string,
      body: CreateArchitectProposalRequest,
      signal?: AbortSignal,
    ): Promise<AiProposalDto> =>
      typed(AiProposalDtoSchema, 'POST', `${org(orgId)}/ai/architect-proposals`, {
        body,
        idempotent: true,
        ...(signal === undefined ? {} : { signal }),
      }),
    /** `POST /operations/{id}/diagnoses`. Advisory only; it changes no operation or environment. */
    createDiagnosis: (orgId: string, operationId: string, signal?: AbortSignal): Promise<AiDiagnosisDto> =>
      typed(AiDiagnosisDtoSchema, 'POST', `${org(orgId)}/operations/${part(operationId)}/diagnoses`, {
        idempotent: true,
        ...(signal === undefined ? {} : { signal }),
      }),
    listDiagnoses: (orgId: string, operationId: string, signal?: AbortSignal): Promise<AiDiagnosisDto[]> =>
      typed(z.array(AiDiagnosisDtoSchema), 'GET', `${org(orgId)}/operations/${part(operationId)}/diagnoses`, {
        ...(signal === undefined ? {} : { signal }),
      }),
    getArchitectProposal: (orgId: string, proposalId: string, signal?: AbortSignal): Promise<AiProposalDto> =>
      typed(AiProposalDtoSchema, 'GET', `${org(orgId)}/ai/architect-proposals/${proposalId}`, {
        ...(signal === undefined ? {} : { signal }),
      }),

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

    // GitHub, repositories and projects (API section 7).
    getGithubApp: (): Promise<GithubAppInfoDto> => typed(GithubAppInfoDtoSchema, 'GET', '/v1/github/app'),
    createGithubInstallLink: (orgId: string): Promise<GithubInstallLinkDto> =>
      typed(GithubInstallLinkDtoSchema, 'POST', `${org(orgId)}/github/install-links`),
    listGithubInstallations: (orgId: string): Promise<GithubInstallationDto[]> =>
      typed(z.array(GithubInstallationDtoSchema), 'GET', `${org(orgId)}/github/installations`),
    listInstallationRepositories: (
      orgId: string,
      installationRecordId: string,
      page: PageParams = {},
    ): Promise<{ items: GithubRepositoryCandidateDto[]; nextCursor: string | null }> =>
      typed(
        pageSchema(GithubRepositoryCandidateDtoSchema),
        'GET',
        `${org(orgId)}/github/installations/${part(installationRecordId)}/repositories`,
        { query: pageQuery(page) },
      ),
    listFixtures: (orgId: string): Promise<FixtureDto[]> =>
      typed(z.array(FixtureDtoSchema), 'GET', `${org(orgId)}/fixtures`),
    connectRepository: (orgId: string, body: ConnectRepositoryRequest): Promise<RepositoryDto> =>
      typed(RepositoryDtoSchema, 'POST', `${org(orgId)}/repositories`, { body, idempotent: true }),
    listRepositories: (
      orgId: string,
      query: PageParams & { includeDisconnected?: boolean | undefined } = {},
    ): Promise<{ items: RepositoryDto[]; nextCursor: string | null }> =>
      typed(pageSchema(RepositoryDtoSchema), 'GET', `${org(orgId)}/repositories`, {
        query: {
          ...pageQuery(query),
          includeDisconnected:
            query.includeDisconnected === undefined ? undefined : String(query.includeDisconnected),
        },
      }),
    getRepository: (orgId: string, repoId: string): Promise<RepositoryDto> =>
      typed(RepositoryDtoSchema, 'GET', `${org(orgId)}/repositories/${part(repoId)}`),
    updateRepository: (
      orgId: string,
      repoId: string,
      body: UpdateRepositoryRequest,
    ): Promise<RepositoryDto> =>
      typed(RepositoryDtoSchema, 'PATCH', `${org(orgId)}/repositories/${part(repoId)}`, { body }),
    async disconnectRepository(orgId: string, repoId: string): Promise<void> {
      await request<undefined>('DELETE', `${org(orgId)}/repositories/${part(repoId)}`);
    },
    listRefs: (
      orgId: string,
      repoId: string,
      type: 'branch' | 'pull_request',
      page: PageParams = {},
    ): Promise<{ items: RefDto[]; nextCursor: string | null }> =>
      typed(pageSchema(RefDtoSchema), 'GET', `${org(orgId)}/repositories/${part(repoId)}/refs`, {
        query: { ...pageQuery(page), type },
      }),
    createProject: (orgId: string, body: CreateProjectRequest): Promise<ProjectDto> =>
      typed(ProjectDtoSchema, 'POST', `${org(orgId)}/projects`, { body, idempotent: true }),
    listProjects: (
      orgId: string,
      query: ProjectListQuery = {},
    ): Promise<{ items: ProjectDto[]; nextCursor: string | null }> =>
      typed(pageSchema(ProjectDtoSchema), 'GET', `${org(orgId)}/projects`, {
        query: {
          ...pageQuery(query),
          repositoryId: query.repositoryId,
          includeArchived: query.includeArchived === undefined ? undefined : String(query.includeArchived),
          sort: query.sort,
        },
      }),
    getProject: (orgId: string, projectId: string): Promise<ProjectDto> =>
      typed(ProjectDtoSchema, 'GET', `${org(orgId)}/projects/${part(projectId)}`),
    updateProject: (orgId: string, projectId: string, body: UpdateProjectRequest): Promise<ProjectDto> =>
      typed(ProjectDtoSchema, 'PATCH', `${org(orgId)}/projects/${part(projectId)}`, { body }),
    archiveProject: (orgId: string, projectId: string): Promise<ProjectDto> =>
      typed(ProjectDtoSchema, 'POST', `${org(orgId)}/projects/${part(projectId)}/archive`),

    // Operations (API section 10).
    listOperations: (
      orgId: string,
      query: OperationListQuery = {},
    ): Promise<{ items: OperationDto[]; nextCursor: string | null }> =>
      typed(pageSchema(OperationDtoSchema), 'GET', `${org(orgId)}/operations`, {
        query: {
          ...pageQuery(query),
          environmentId: query.environmentId,
          projectId: query.projectId,
          type: query.type,
          status: query.status,
        },
      }),
    getOperation: (orgId: string, operationId: string): Promise<OperationDto> =>
      typed(OperationDtoSchema, 'GET', `${org(orgId)}/operations/${part(operationId)}`),

    // Specs, environments and plans (API sections 7 to 9).
    createSpec: (orgId: string, projectId: string, body: CreateSpecRequest): Promise<CreateSpecResponse> =>
      typed(CreateSpecResponseSchema, 'POST', `${org(orgId)}/projects/${part(projectId)}/specs`, {
        body,
        idempotent: true,
      }),
    listSpecs: (
      orgId: string,
      projectId: string,
      query: PageParams & { includeArchived?: boolean | undefined } = {},
    ): Promise<{ items: SpecDto[]; nextCursor: string | null }> =>
      typed(pageSchema(SpecDtoSchema), 'GET', `${org(orgId)}/projects/${part(projectId)}/specs`, {
        query: {
          ...pageQuery(query),
          includeArchived: query.includeArchived === undefined ? undefined : String(query.includeArchived),
        },
      }),
    getSpec: (orgId: string, specId: string): Promise<SpecDto> =>
      typed(SpecDtoSchema, 'GET', `${org(orgId)}/specs/${part(specId)}`),
    listSpecRevisions: (
      orgId: string,
      specId: string,
      query: PageParams = {},
    ): Promise<{ items: SpecRevisionDto[]; nextCursor: string | null }> =>
      typed(pageSchema(SpecRevisionDtoSchema), 'GET', `${org(orgId)}/specs/${part(specId)}/revisions`, {
        query: pageQuery(query),
      }),
    getSpecRevision: (orgId: string, specId: string, revision: number): Promise<SpecRevisionDto> =>
      typed(
        SpecRevisionDtoSchema,
        'GET',
        `${org(orgId)}/specs/${part(specId)}/revisions/${String(revision)}`,
      ),
    createSpecRevision: (
      orgId: string,
      specId: string,
      body: CreateSpecRevisionRequest,
    ): Promise<SpecRevisionDto> =>
      typed(SpecRevisionDtoSchema, 'POST', `${org(orgId)}/specs/${part(specId)}/revisions`, {
        body,
        idempotent: true,
      }),
    archiveSpec: (orgId: string, specId: string): Promise<SpecDto> =>
      typed(SpecDtoSchema, 'POST', `${org(orgId)}/specs/${part(specId)}/archive`),
    validateSpec: (
      orgId: string,
      body: ValidateSpecRequest,
      signal?: AbortSignal,
    ): Promise<SpecValidationResultDto> =>
      typed(SpecValidationResultDtoSchema, 'POST', `${org(orgId)}/spec-validations`, {
        body,
        ...(signal === undefined ? {} : { signal }),
      }),
    // Analyses and component overrides (API section 7).
    createAnalysis: (
      orgId: string,
      projectId: string,
      body: CreateAnalysisRequest = {},
    ): Promise<CreateAnalysisResponse> =>
      typed(CreateAnalysisResponseSchema, 'POST', `${org(orgId)}/projects/${part(projectId)}/analyses`, {
        body,
        idempotent: true,
      }),
    listAnalyses: (
      orgId: string,
      projectId: string,
      query: PageParams = {},
    ): Promise<{ items: AnalysisDto[]; nextCursor: string | null }> =>
      typed(pageSchema(AnalysisDtoSchema), 'GET', `${org(orgId)}/projects/${part(projectId)}/analyses`, {
        query: pageQuery(query),
      }),
    /** `result` is the effective result (overrides applied). */
    getAnalysis: (orgId: string, analysisId: string): Promise<AnalysisDto> =>
      typed(AnalysisDtoSchema, 'GET', `${org(orgId)}/analyses/${part(analysisId)}`),
    /** The overrides and their ETag (`"<version>"`, `"0"` when none), to send back as `If-Match`. */
    async getComponentOverrides(
      orgId: string,
      projectId: string,
    ): Promise<{ overrides: ComponentOverridesDto; etag: string }> {
      const { data, etag } = await typedWithEtag(
        ComponentOverridesDtoSchema,
        'GET',
        `${org(orgId)}/projects/${part(projectId)}/component-overrides`,
      );
      return { overrides: data, etag: etag ?? `"${String(data.version)}"` };
    },
    async putComponentOverrides(
      orgId: string,
      projectId: string,
      overrides: ComponentOverridesDoc,
      ifMatch: string,
    ): Promise<{ overrides: ComponentOverridesDto; etag: string }> {
      const { data, etag } = await typedWithEtag(
        ComponentOverridesDtoSchema,
        'PUT',
        `${org(orgId)}/projects/${part(projectId)}/component-overrides`,
        { body: { overrides }, ifMatch },
      );
      return { overrides: data, etag: etag ?? `"${String(data.version)}"` };
    },
    createEnvironment: (orgId: string, body: CreateEnvironmentRequest): Promise<EnvironmentDto> =>
      typed(EnvironmentDtoSchema, 'POST', `${org(orgId)}/environments`, { body, idempotent: true }),
    listEnvironments: (
      orgId: string,
      query: EnvironmentListQuery = {},
    ): Promise<{ items: EnvironmentDto[]; nextCursor: string | null }> =>
      typed(pageSchema(EnvironmentDtoSchema), 'GET', `${org(orgId)}/environments`, {
        query: {
          ...pageQuery(query),
          projectId: query.projectId,
          status: query.status,
          targetId: query.targetId,
          q: query.q,
          includeDeleted: query.includeDeleted === undefined ? undefined : String(query.includeDeleted),
          sort: query.sort,
        },
      }),
    getEnvironment: (orgId: string, envId: string): Promise<EnvironmentDto> =>
      typed(EnvironmentDtoSchema, 'GET', `${org(orgId)}/environments/${part(envId)}`),
    listEnvironmentResources: (orgId: string, envId: string): Promise<ResourceDto[]> =>
      typed(z.array(ResourceDtoSchema), 'GET', `${org(orgId)}/environments/${part(envId)}/resources`),
    listEnvironmentEvents: (
      orgId: string,
      envId: string,
      query: { afterSeq?: number | undefined; limit?: number | undefined } = {},
    ): Promise<EnvironmentEventsDto> =>
      typed(EnvironmentEventsDtoSchema, 'GET', `${org(orgId)}/environments/${part(envId)}/events`, {
        query: {
          afterSeq: query.afterSeq === undefined ? undefined : String(query.afterSeq),
          limit: query.limit === undefined ? undefined : String(query.limit),
        },
      }),
    createPlan: (
      orgId: string,
      envId: string,
      body: Omit<CreatePlanRequest, 'prepare'> & { prepare?: boolean } = {},
    ): Promise<PlanDto> =>
      typed(PlanDtoSchema, 'POST', `${org(orgId)}/environments/${part(envId)}/plans`, {
        body,
        idempotent: true,
      }),
    listPlans: (
      orgId: string,
      envId: string,
      query: PageParams = {},
    ): Promise<{ items: PlanSummaryDto[]; nextCursor: string | null }> =>
      typed(pageSchema(PlanSummaryDtoSchema), 'GET', `${org(orgId)}/environments/${part(envId)}/plans`, {
        query: pageQuery(query),
      }),
    getPlan: (orgId: string, planId: string): Promise<PlanDto> =>
      typed(PlanDtoSchema, 'GET', `${org(orgId)}/plans/${part(planId)}`),
    preparePlan: (orgId: string, planId: string): Promise<PreparePlanResponse> =>
      typed(PreparePlanResponseSchema, 'POST', `${org(orgId)}/plans/${part(planId)}/prepare`, {
        idempotent: true,
      }),
    cancelPlan: (orgId: string, planId: string): Promise<PlanDto> =>
      typed(PlanDtoSchema, 'POST', `${org(orgId)}/plans/${part(planId)}/cancel`),
    approvePlan: (orgId: string, planId: string, body: ApprovePlanRequest): Promise<ApprovePlanResponse> =>
      typed(ApprovePlanResponseSchema, 'POST', `${org(orgId)}/plans/${part(planId)}/approvals`, {
        body,
        idempotent: true,
      }),
    applyPlan: (orgId: string, planId: string, body: { approvalId: string }): Promise<ApplyPlanResponse> =>
      typed(ApplyPlanResponseSchema, 'POST', `${org(orgId)}/plans/${part(planId)}/apply`, {
        body,
        idempotent: true,
      }),
    deleteEnvironment: (orgId: string, envId: string): Promise<EnvironmentActionResponse> =>
      typed(EnvironmentActionResponseSchema, 'DELETE', `${org(orgId)}/environments/${part(envId)}`, {
        idempotent: true,
      }),
    forceDestroyEnvironment: (
      orgId: string,
      envId: string,
      body: { confirmName: string },
    ): Promise<EnvironmentActionResponse> =>
      typed(
        EnvironmentActionResponseSchema,
        'POST',
        `${org(orgId)}/environments/${part(envId)}/force-destroy`,
        { body, idempotent: true },
      ),
    extendEnvironment: (orgId: string, envId: string, body: { hours: number }): Promise<EnvironmentDto> =>
      typed(EnvironmentDtoSchema, 'POST', `${org(orgId)}/environments/${part(envId)}/extend`, { body }),
    reconcileEnvironment: (orgId: string, envId: string): Promise<ReconcileEnvironmentResponse> =>
      typed(ReconcileResponseSchema, 'POST', `${org(orgId)}/environments/${part(envId)}/reconcile`, {
        idempotent: true,
      }),
    getOperationLogs: (
      orgId: string,
      operationId: string,
      query: { afterSeq?: number; limit?: number; attempt?: number } = {},
    ): Promise<OperationLogsResponse> =>
      typed(OperationLogsResponseSchema, 'GET', `${org(orgId)}/operations/${part(operationId)}/logs`, {
        query: {
          afterSeq: query.afterSeq === undefined ? undefined : String(query.afterSeq),
          limit: query.limit === undefined ? undefined : String(query.limit),
          attempt: query.attempt === undefined ? undefined : String(query.attempt),
        },
      }),
    cancelOperation: (orgId: string, operationId: string): Promise<OperationDto> =>
      typed(OperationDtoSchema, 'POST', `${org(orgId)}/operations/${part(operationId)}/cancel`),
    retryOperation: (orgId: string, operationId: string): Promise<RetryOperationResponse> =>
      typed(RetryOperationResponseSchema, 'POST', `${org(orgId)}/operations/${part(operationId)}/retry`, {
        idempotent: true,
      }),
    revokeApproval: (orgId: string, approvalId: string): Promise<ApprovalDto> =>
      typed(ApprovalDtoSchema, 'DELETE', `${org(orgId)}/approvals/${part(approvalId)}`),

    /** URL that starts GitHub sign-in. The browser navigates to it; the API answers with a redirect. */
    githubLoginUrl(returnTo: string): string {
      return buildUrl(o.baseUrl, '/v1/auth/github/start', { returnTo });
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
