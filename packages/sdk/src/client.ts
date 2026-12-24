import { randomUUID } from 'node:crypto';
import createClient from 'openapi-fetch';
import { errorFromResponse } from './errors.js';
import type { components, paths } from './generated/schema.js';
import { createRetryingFetch } from './retry.js';
import { pollUntilTerminal } from './wait.js';

type Schemas = components['schemas'];
export type EnvironmentDto = Schemas['EnvironmentDto'];
export type PlanDto = Schemas['PlanDto'];
export type OperationDto = Schemas['OperationDto'];
export type ApprovalDto = Schemas['ApprovalDto'];
export type EventEnvelope = Schemas['EnvironmentEventsDto']['items'][number];
export type CreateEnvironmentRequest = Schemas['CreateEnvironmentRequest'];
export type CreatePlanRequest = Schemas['CreatePlanRequest'];
export type ApprovePlanRequest = Schemas['ApprovePlanRequest'];
export type ListEnvironmentsQuery = NonNullable<
  paths['/v1/orgs/{orgId}/environments']['get']['parameters']['query']
>;
export type Page<T> = { items: T[]; nextCursor: string | null };

/**
 * Every operation the SDK calls, as `METHOD path`. The generated types do not carry `x-cloudforge-idempotent`, so
 * this list is kept by hand and a unit test compares it with `apps/api/openapi/openapi.json`.
 */
export const IDEMPOTENT_OPERATIONS = [
  'POST /v1/orgs/{orgId}/environments',
  'DELETE /v1/orgs/{orgId}/environments/{envId}',
  'POST /v1/orgs/{orgId}/environments/{envId}/plans',
  'POST /v1/orgs/{orgId}/plans/{planId}/approvals',
] as const;
export const READ_OPERATIONS = [
  'GET /v1/orgs/{orgId}/environments',
  'GET /v1/orgs/{orgId}/environments/{envId}',
  'GET /v1/orgs/{orgId}/environments/{envId}/events',
  'GET /v1/orgs/{orgId}/plans/{planId}',
  'GET /v1/orgs/{orgId}/operations/{operationId}',
] as const;

export type ClientOptions = { baseUrl: string; apiKey: string; fetch?: typeof fetch; userAgent?: string };
type KeyOpt = { idempotencyKey?: string };

export interface CloudForgeClient {
  environments: {
    create(orgId: string, body: CreateEnvironmentRequest, opts?: KeyOpt): Promise<EnvironmentDto>;
    get(orgId: string, envId: string): Promise<EnvironmentDto>;
    list(orgId: string, query?: ListEnvironmentsQuery): Promise<Page<EnvironmentDto>>;
    delete(
      orgId: string,
      envId: string,
      opts?: KeyOpt,
    ): Promise<{ environment: EnvironmentDto; operation: OperationDto | null }>;
    events(
      orgId: string,
      envId: string,
      afterSeq?: number,
    ): Promise<{ items: EventEnvelope[]; nextAfterSeq: number | null }>;
  };
  plans: {
    create(orgId: string, envId: string, body: CreatePlanRequest, opts?: KeyOpt): Promise<PlanDto>;
    get(orgId: string, planId: string): Promise<PlanDto>;
    approve(
      orgId: string,
      planId: string,
      body: ApprovePlanRequest,
      opts?: KeyOpt,
    ): Promise<{ approval: ApprovalDto; operation: OperationDto | null }>;
  };
  operations: {
    get(orgId: string, opId: string): Promise<OperationDto>;
    waitForTerminal(
      orgId: string,
      opId: string,
      opts?: { timeoutMs?: number; pollMs?: number },
    ): Promise<OperationDto>;
  };
}

function unwrap<T>(result: { data?: T; error?: unknown; response: Response }): T {
  if (result.response.ok && result.data !== undefined) return result.data;
  throw errorFromResponse(result.response, result.error);
}

/**
 * Creates the client. One idempotency key is made per call (or taken from `opts.idempotencyKey`) and is sent again on
 * every retry. Only the operations in `IDEMPOTENT_OPERATIONS` send the header.
 *
 * @see docs/specs/INTEGRATION.md#3-typescript-sdk-cloudforgesdk
 */
export function createCloudForgeClient(opts: ClientOptions): CloudForgeClient {
  const baseFetch = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const http = createClient<paths>({
    baseUrl: opts.baseUrl,
    fetch: createRetryingFetch({ fetch: baseFetch }),
    headers: {
      Authorization: `Bearer ${opts.apiKey}`,
      'User-Agent': opts.userAgent ?? 'cloudforge-sdk/1.0.0-dev',
    },
  });
  const key = (o?: KeyOpt): string => o?.idempotencyKey ?? randomUUID();

  const operations: CloudForgeClient['operations'] = {
    async get(orgId, opId) {
      return unwrap(
        await http.GET('/v1/orgs/{orgId}/operations/{operationId}', {
          params: { path: { orgId, operationId: opId } },
        }),
      );
    },
    waitForTerminal(orgId, opId, o) {
      return pollUntilTerminal(() => operations.get(orgId, opId), o);
    },
  };

  return {
    environments: {
      async create(orgId, body, o) {
        return unwrap(
          await http.POST('/v1/orgs/{orgId}/environments', {
            params: { path: { orgId }, header: { 'Idempotency-Key': key(o) } },
            body,
          }),
        );
      },
      async get(orgId, envId) {
        return unwrap(
          await http.GET('/v1/orgs/{orgId}/environments/{envId}', { params: { path: { orgId, envId } } }),
        );
      },
      async list(orgId, query) {
        return unwrap(
          await http.GET('/v1/orgs/{orgId}/environments', {
            params: { path: { orgId }, ...(query === undefined ? {} : { query }) },
          }),
        );
      },
      async delete(orgId, envId, o) {
        return unwrap(
          await http.DELETE('/v1/orgs/{orgId}/environments/{envId}', {
            params: { path: { orgId, envId }, header: { 'Idempotency-Key': key(o) } },
          }),
        );
      },
      async events(orgId, envId, afterSeq) {
        return unwrap(
          await http.GET('/v1/orgs/{orgId}/environments/{envId}/events', {
            params: { path: { orgId, envId }, ...(afterSeq === undefined ? {} : { query: { afterSeq } }) },
          }),
        );
      },
    },
    plans: {
      async create(orgId, envId, body, o) {
        return unwrap(
          await http.POST('/v1/orgs/{orgId}/environments/{envId}/plans', {
            params: { path: { orgId, envId }, header: { 'Idempotency-Key': key(o) } },
            body,
          }),
        );
      },
      async get(orgId, planId) {
        return unwrap(
          await http.GET('/v1/orgs/{orgId}/plans/{planId}', { params: { path: { orgId, planId } } }),
        );
      },
      async approve(orgId, planId, body, o) {
        return unwrap(
          await http.POST('/v1/orgs/{orgId}/plans/{planId}/approvals', {
            params: { path: { orgId, planId }, header: { 'Idempotency-Key': key(o) } },
            body,
          }),
        );
      },
    },
    operations,
  };
}
