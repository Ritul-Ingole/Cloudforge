import type { ApiKeyService } from '@cloudforge/application';
import {
  ApiKeyDtoSchema,
  CreateApiKeyRequestSchema,
  CreateApiKeyResponseSchema,
} from '@cloudforge/contracts';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import { createApiKey, listApiKeys, revokeApiKey } from './handlers.js';
import { z } from 'zod';

/**
 * API key management. Only users with `api_keys.manage` can use these; no API key scope grants it.
 *
 * @see docs/specs/API.md#6-organizations-and-administration
 */
export function apiKeyRoutes(keys: ApiKeyService): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/api-keys',
      auth: 'session',
      operationId: 'createApiKey',
      summary: 'Create api key',
      responses: { 201: CreateApiKeyResponseSchema },
      permission: 'api_keys.manage',
      idempotent: true,
      shownOnce: ['secret'],
      body: CreateApiKeyRequestSchema,
      handler: createApiKey(keys),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/api-keys',
      auth: 'session',
      operationId: 'listApiKeys',
      summary: 'List api keys',
      responses: { 200: z.array(ApiKeyDtoSchema) },
      permission: 'api_keys.manage',
      handler: listApiKeys(keys),
    }),
    route({
      method: 'delete',
      path: '/v1/orgs/:orgId/api-keys/:keyId',
      auth: 'session',
      operationId: 'revokeApiKey',
      summary: 'Revoke api key',
      responses: { 204: null },
      permission: 'api_keys.manage',
      handler: revokeApiKey(keys),
    }),
  ] as RouteDef<unknown, unknown>[];
}
