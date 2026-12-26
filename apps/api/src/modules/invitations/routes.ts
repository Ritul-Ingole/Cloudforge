import type { InvitationService } from '@cloudforge/application';
import {
  AcceptInvitationRequestSchema,
  CreateInvitationRequestSchema,
  CreateInvitationResponseSchema,
  InvitationDtoSchema,
  OrganizationDtoSchema,
} from '@cloudforge/contracts';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { acceptInvitation, createInvitation, listInvitations, revokeInvitation } from './handlers.js';
import { z } from 'zod';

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
      auth: 'session',
      operationId: 'createInvitation',
      summary: 'Create invitation',
      responses: { 201: CreateInvitationResponseSchema },
      errors: [403],
      permission: 'invitations.manage',
      idempotent: true,
      shownOnce: ['token', 'acceptUrl'],
      body: CreateInvitationRequestSchema,
      handler: createInvitation(invitations, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/invitations',
      auth: 'session',
      operationId: 'listInvitations',
      summary: 'List invitations',
      responses: { 200: z.array(InvitationDtoSchema) },
      permission: 'invitations.manage',
      handler: listInvitations(invitations),
    }),
    route({
      method: 'delete',
      path: '/v1/orgs/:orgId/invitations/:invitationId',
      auth: 'session',
      operationId: 'revokeInvitation',
      summary: 'Revoke invitation',
      responses: { 204: null },
      errors: [409],
      permission: 'invitations.manage',
      handler: revokeInvitation(invitations, authz),
    }),
    route({
      method: 'post',
      path: '/v1/invitations/accept',
      operationId: 'acceptInvitation',
      summary: 'Accept invitation',
      responses: { 200: OrganizationDtoSchema },
      errors: [409, 410, 422],
      permission: 'authenticated',
      rateLimit: 'auth',
      body: AcceptInvitationRequestSchema,
      handler: acceptInvitation(invitations),
    }),
  ] as RouteDef<unknown, unknown>[];
}
