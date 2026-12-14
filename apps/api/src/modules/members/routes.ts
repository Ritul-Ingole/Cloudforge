import type { MemberService } from '@cloudforge/application';
import { UpdateMemberRoleRequestSchema } from '@cloudforge/contracts';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { listMembers, removeMember, updateMemberRole } from './handlers.js';

/**
 * Member endpoints. `DELETE` declares `org.read` because any member may leave; removing someone else
 * is checked against `members.manage` inside the service.
 *
 * @see docs/specs/API.md#6-organizations-and-administration
 */
export function memberRoutes(members: MemberService, authz: Authorizer): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/members',
      permission: 'members.read',
      handler: listMembers(members),
    }),
    route({
      method: 'patch',
      path: '/v1/orgs/:orgId/members/:userId',
      permission: 'members.manage',
      body: UpdateMemberRoleRequestSchema,
      handler: updateMemberRole(members, authz),
    }),
    route({
      method: 'delete',
      path: '/v1/orgs/:orgId/members/:userId',
      permission: 'org.read',
      handler: removeMember(members, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
