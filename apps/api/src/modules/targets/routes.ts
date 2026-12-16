import type { TargetService } from '@cloudforge/application';
import { CreateTargetRequestSchema, UpdateTargetRequestSchema } from '@cloudforge/contracts';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { createTarget, getTarget, listTargets, updateTarget } from './handlers.js';

/** @see docs/specs/API.md#6-organizations-and-administration */
export function targetRoutes(targets: TargetService, authz: Authorizer): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/targets',
      permission: 'targets.read',
      handler: listTargets(targets, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/targets',
      permission: 'targets.manage',
      idempotent: true,
      body: CreateTargetRequestSchema,
      handler: createTarget(targets, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/targets/:targetId',
      permission: 'targets.read',
      handler: getTarget(targets, authz),
    }),
    route({
      method: 'patch',
      path: '/v1/orgs/:orgId/targets/:targetId',
      permission: 'targets.manage',
      body: UpdateTargetRequestSchema,
      handler: updateTarget(targets, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
