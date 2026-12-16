import type { OrgPolicyService } from '@cloudforge/application';
import { UpdateOrgPolicyRequestSchema } from '@cloudforge/contracts';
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
      permission: 'policy.read',
      handler: getOrgPolicy(policy, authz),
    }),
    route({
      method: 'put',
      path: '/v1/orgs/:orgId/policy',
      permission: 'policy.update',
      body: UpdateOrgPolicyRequestSchema,
      handler: updateOrgPolicy(policy, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
