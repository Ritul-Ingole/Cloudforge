import type {
  EnvironmentIntentService,
  EnvironmentService,
  ReconcileRequestService,
} from '@cloudforge/application';
import {
  CreateEnvironmentRequestSchema,
  ListEnvironmentEventsQuerySchema,
  ListEnvironmentsQuerySchema,
} from '@cloudforge/contracts';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { deleteEnvironment } from './delete.js';
import { ExtendEnvironmentRequestSchema, extendEnvironment } from './extend.js';
import { ForceDestroyRequestSchema, forceDestroyEnvironment } from './force-destroy.js';
import { reconcileEnvironment } from './reconcile.js';
import {
  createEnvironment,
  getEnvironment,
  listEnvironmentEvents,
  listEnvironmentResources,
  listEnvironments,
} from './handlers.js';

/** @see docs/specs/API.md#8-environments */
export function environmentRoutes(
  environments: EnvironmentService,
  intents: EnvironmentIntentService,
  reconciles: ReconcileRequestService,
  authz: Authorizer,
): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/environments',
      permission: 'environments.create',
      idempotent: true,
      body: CreateEnvironmentRequestSchema,
      handler: createEnvironment(environments, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/environments',
      permission: 'environments.read',
      query: ListEnvironmentsQuerySchema,
      handler: listEnvironments(environments, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/environments/:envId',
      permission: 'environments.read',
      handler: getEnvironment(environments, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/environments/:envId/resources',
      permission: 'environments.read',
      handler: listEnvironmentResources(environments, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/environments/:envId/events',
      permission: 'environments.read',
      query: ListEnvironmentEventsQuerySchema,
      handler: listEnvironmentEvents(environments, authz),
    }),
    route({
      method: 'delete',
      path: '/v1/orgs/:orgId/environments/:envId',
      permission: 'environments.delete',
      handler: deleteEnvironment(environments, intents, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/environments/:envId/force-destroy',
      permission: 'environments.force_destroy',
      body: ForceDestroyRequestSchema,
      handler: forceDestroyEnvironment(environments, intents, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/environments/:envId/extend',
      permission: 'environments.extend',
      body: ExtendEnvironmentRequestSchema,
      handler: extendEnvironment(environments, intents, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/environments/:envId/reconcile',
      permission: 'operations.reconcile',
      idempotent: true,
      handler: reconcileEnvironment(reconciles, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
