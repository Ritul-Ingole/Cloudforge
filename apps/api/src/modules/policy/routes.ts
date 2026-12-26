import type { OrgPolicyService } from '@cloudforge/application';
import { OrgPolicyDtoSchema, UpdateOrgPolicyRequestSchema } from '@cloudforge/contracts';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { getOrgPolicy, updateOrgPolicy } from './handlers.js';

/** @see docs/specs/API.md#6-organizations-and-administration */
export function policyRoutes(policy: OrgPolicyService, authz: Authorizer): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/policy',
      operationId: 'getOrgPolicy',
      summary: 'Get org policy',
      responses: { 200: OrgPolicyDtoSchema },
      permission: 'policy.read',
      handler: getOrgPolicy(policy, authz),
    }),
    route({
      method: 'put',
      path: '/v1/orgs/:orgId/policy',
      auth: 'session',
      operationId: 'updateOrgPolicy',
      summary: 'Update org policy',
      responses: { 200: OrgPolicyDtoSchema },
      errors: [400, 409],
      permission: 'policy.update',
      body: UpdateOrgPolicyRequestSchema,
      handler: updateOrgPolicy(policy, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
