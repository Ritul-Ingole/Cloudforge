import type { OrganizationService } from '@cloudforge/application';
import {
  CreateOrganizationRequestSchema,
  OrganizationDtoSchema,
  UpdateOrganizationRequestSchema,
} from '@cloudforge/contracts';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import { createOrganization, getOrganization, listMyOrganizations, updateOrganization } from './handlers.js';
import { z } from 'zod';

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
      operationId: 'listMyOrganizations',
      summary: 'List my organizations',
      responses: { 200: z.array(OrganizationDtoSchema) },
      permission: 'authenticated',
      handler: listMyOrganizations(orgs),
    }),
    route({
      method: 'post',
      path: '/v1/orgs',
      auth: 'session',
      operationId: 'createOrganization',
      summary: 'Create organization',
      responses: { 201: OrganizationDtoSchema },
      errors: [409],
      permission: 'authenticated',
      idempotent: true,
      body: CreateOrganizationRequestSchema,
      handler: createOrganization(orgs),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId',
      operationId: 'getOrganization',
      summary: 'Get organization',
      responses: { 200: OrganizationDtoSchema },
      errors: [404],
      permission: 'org.read',
      handler: getOrganization(orgs),
    }),
    route({
      method: 'patch',
      path: '/v1/orgs/:orgId',
      auth: 'session',
      operationId: 'updateOrganization',
      summary: 'Update organization',
      responses: { 200: OrganizationDtoSchema },
      permission: 'org.update',
      body: UpdateOrganizationRequestSchema,
      handler: updateOrganization(orgs),
    }),
  ] as RouteDef<unknown, unknown>[];
}
