import type { ApiKeyService } from '@cloudforge/application';
import { CreateApiKeyRequestSchema } from '@cloudforge/contracts';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import { createApiKey, listApiKeys, revokeApiKey } from './handlers.js';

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
      permission: 'api_keys.manage',
      idempotent: true,
      shownOnce: ['secret'],
      body: CreateApiKeyRequestSchema,
      handler: createApiKey(keys),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/api-keys',
      permission: 'api_keys.manage',
      handler: listApiKeys(keys),
    }),
    route({
      method: 'delete',
      path: '/v1/orgs/:orgId/api-keys/:keyId',
      permission: 'api_keys.manage',
      handler: revokeApiKey(keys),
    }),
  ] as RouteDef<unknown, unknown>[];
}
