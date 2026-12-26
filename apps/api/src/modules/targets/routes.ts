import type { TargetService } from '@cloudforge/application';
import { CreateTargetRequestSchema, TargetDtoSchema, UpdateTargetRequestSchema } from '@cloudforge/contracts';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { createTarget, getTarget, listTargets, updateTarget } from './handlers.js';
import { z } from 'zod';

/** @see docs/specs/API.md#6-organizations-and-administration */
export function targetRoutes(targets: TargetService, authz: Authorizer): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/targets',
      operationId: 'listTargets',
      summary: 'List targets',
      responses: { 200: z.array(TargetDtoSchema) },
      permission: 'targets.read',
      handler: listTargets(targets, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/targets',
      auth: 'session',
      operationId: 'createTarget',
      summary: 'Create target',
      responses: { 201: TargetDtoSchema },
      errors: [400, 409],
      permission: 'targets.manage',
      idempotent: true,
      body: CreateTargetRequestSchema,
      handler: createTarget(targets, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/targets/:targetId',
      operationId: 'getTarget',
      summary: 'Get target',
      responses: { 200: TargetDtoSchema },
      permission: 'targets.read',
      handler: getTarget(targets, authz),
    }),
    route({
      method: 'patch',
      path: '/v1/orgs/:orgId/targets/:targetId',
      auth: 'session',
      operationId: 'updateTarget',
      summary: 'Update target',
      responses: { 200: TargetDtoSchema },
      errors: [422],
      permission: 'targets.manage',
      body: UpdateTargetRequestSchema,
      handler: updateTarget(targets, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
