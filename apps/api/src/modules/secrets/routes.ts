import type { SecretService } from '@cloudforge/application';
import { PutSecretRequestSchema } from '@cloudforge/contracts';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { deleteSecret, listSecrets, putSecret } from './handlers.js';

/** Org secrets are write-only: no route returns a value. @see docs/specs/API.md#6-organizations-and-administration */
export function secretRoutes(secrets: SecretService, authz: Authorizer): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/secrets',
      permission: 'secrets.read_names',
      handler: listSecrets(secrets, authz),
    }),
    route({
      method: 'put',
      path: '/v1/orgs/:orgId/secrets/:name',
      permission: 'secrets.write',
      body: PutSecretRequestSchema,
      handler: putSecret(secrets, authz),
    }),
    route({
      method: 'delete',
      path: '/v1/orgs/:orgId/secrets/:name',
      permission: 'secrets.write',
      handler: deleteSecret(secrets, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
