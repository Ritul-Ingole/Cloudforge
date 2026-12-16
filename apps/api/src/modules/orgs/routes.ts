import type { OrganizationService } from '@cloudforge/application';
import { CreateOrganizationRequestSchema, UpdateOrganizationRequestSchema } from '@cloudforge/contracts';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import { createOrganization, getOrganization, listMyOrganizations, updateOrganization } from './handlers.js';

/**
 * Organization endpoints.
 *
 * @see docs/specs/API.md#6-organizations-and-administration
 */
export function orgRoutes(orgs: OrganizationService): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'get',
      path: '/v1/orgs',
      permission: 'authenticated',
      handler: listMyOrganizations(orgs),
    }),
    route({
      method: 'post',
      path: '/v1/orgs',
      permission: 'authenticated',
      idempotent: true,
      body: CreateOrganizationRequestSchema,
      handler: createOrganization(orgs),
    }),
    route({ method: 'get', path: '/v1/orgs/:orgId', permission: 'org.read', handler: getOrganization(orgs) }),
    route({
      method: 'patch',
      path: '/v1/orgs/:orgId',
      permission: 'org.update',
      body: UpdateOrganizationRequestSchema,
      handler: updateOrganization(orgs),
    }),
  ] as RouteDef<unknown, unknown>[];
}
