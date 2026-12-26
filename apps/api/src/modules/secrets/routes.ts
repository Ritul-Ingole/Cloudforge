import type { SecretService } from '@cloudforge/application';
import { PutSecretRequestSchema, SecretDtoSchema } from '@cloudforge/contracts';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { deleteSecret, listSecrets, putSecret } from './handlers.js';
import { z } from 'zod';

/** Org secrets are write-only: no route returns a value. @see docs/specs/API.md#6-organizations-and-administration */
export function secretRoutes(secrets: SecretService, authz: Authorizer): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/secrets',
      auth: 'session',
      operationId: 'listSecrets',
      summary: 'List secrets',
      responses: { 200: z.array(SecretDtoSchema) },
      permission: 'secrets.read_names',
      handler: listSecrets(secrets, authz),
    }),
    route({
      method: 'put',
      path: '/v1/orgs/:orgId/secrets/:name',
      auth: 'session',
      operationId: 'putSecret',
      summary: 'Put secret',
      responses: { 200: SecretDtoSchema },
      errors: [400],
      permission: 'secrets.write',
      body: PutSecretRequestSchema,
      handler: putSecret(secrets, authz),
    }),
    route({
      method: 'delete',
      path: '/v1/orgs/:orgId/secrets/:name',
      auth: 'session',
      operationId: 'deleteSecret',
      summary: 'Delete secret',
      responses: { 204: null },
      errors: [409],
      permission: 'secrets.write',
      handler: deleteSecret(secrets, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
