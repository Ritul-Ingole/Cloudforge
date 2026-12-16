import type { InvitationService } from '@cloudforge/application';
import { AcceptInvitationRequestSchema, CreateInvitationRequestSchema } from '@cloudforge/contracts';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { acceptInvitation, createInvitation, listInvitations, revokeInvitation } from './handlers.js';

/**
 * Invitation endpoints.
 *
 * @see docs/specs/API.md#6-organizations-and-administration
 */
export function invitationRoutes(
  invitations: InvitationService,
  authz: Authorizer,
): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/invitations',
      permission: 'invitations.manage',
      idempotent: true,
      shownOnce: ['token', 'acceptUrl'],
      body: CreateInvitationRequestSchema,
      handler: createInvitation(invitations, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/invitations',
      permission: 'invitations.manage',
      handler: listInvitations(invitations),
    }),
    route({
      method: 'delete',
      path: '/v1/orgs/:orgId/invitations/:invitationId',
      permission: 'invitations.manage',
      handler: revokeInvitation(invitations, authz),
    }),
    route({
      method: 'post',
      path: '/v1/invitations/accept',
      permission: 'authenticated',
      rateLimit: 'auth',
      body: AcceptInvitationRequestSchema,
      handler: acceptInvitation(invitations),
    }),
  ] as RouteDef<unknown, unknown>[];
}
