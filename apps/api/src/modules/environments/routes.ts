import type { EnvironmentService } from '@cloudforge/application';
import {
  CreateEnvironmentRequestSchema,
  ListEnvironmentEventsQuerySchema,
  ListEnvironmentsQuerySchema,
} from '@cloudforge/contracts';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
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
  ] as RouteDef<unknown, unknown>[];
}
