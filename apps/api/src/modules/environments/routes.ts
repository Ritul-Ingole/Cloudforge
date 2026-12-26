import type {
  EnvironmentIntentService,
  EnvironmentService,
  ReconcileRequestService,
} from '@cloudforge/application';
import {
  CreateEnvironmentRequestSchema,
  DeleteEnvironmentResponseSchema,
  EnvironmentDtoSchema,
  EnvironmentEventsDtoSchema,
  ForceDestroyEnvironmentResponseSchema,
  ListEnvironmentEventsQuerySchema,
  ListEnvironmentsQuerySchema,
  ReconcileEnvironmentResponseSchema,
  ResourceDtoSchema,
  pageSchema,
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
import { z } from 'zod';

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
      operationId: 'createEnvironment',
      summary: 'Create environment',
      responses: { 201: EnvironmentDtoSchema },
      errors: [404, 409, 422],
      permission: 'environments.create',
      idempotent: true,
      body: CreateEnvironmentRequestSchema,
      handler: createEnvironment(environments, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/environments',
      operationId: 'listEnvironments',
      summary: 'List environments',
      responses: { 200: pageSchema(EnvironmentDtoSchema) },
      permission: 'environments.read',
      query: ListEnvironmentsQuerySchema,
      handler: listEnvironments(environments, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/environments/:envId',
      operationId: 'getEnvironment',
      summary: 'Get environment',
      responses: { 200: EnvironmentDtoSchema },
      permission: 'environments.read',
      handler: getEnvironment(environments, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/environments/:envId/resources',
      operationId: 'listEnvironmentResources',
      summary: 'List environment resources',
      responses: { 200: z.array(ResourceDtoSchema) },
      permission: 'environments.read',
      handler: listEnvironmentResources(environments, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/environments/:envId/events',
      operationId: 'listEnvironmentEvents',
      summary: 'List environment events',
      responses: { 200: EnvironmentEventsDtoSchema },
      permission: 'environments.read',
      query: ListEnvironmentEventsQuerySchema,
      handler: listEnvironmentEvents(environments, authz),
    }),
    route({
      method: 'delete',
      path: '/v1/orgs/:orgId/environments/:envId',
      operationId: 'deleteEnvironment',
      summary: 'Delete environment',
      responses: { 202: DeleteEnvironmentResponseSchema },
      errors: [409],
      permission: 'environments.delete',
      idempotent: true,
      handler: deleteEnvironment(environments, intents, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/environments/:envId/force-destroy',
      auth: 'session',
      operationId: 'forceDestroyEnvironment',
      summary: 'Force destroy environment',
      responses: { 202: ForceDestroyEnvironmentResponseSchema },
      errors: [400, 409],
      permission: 'environments.force_destroy',
      idempotent: true,
      body: ForceDestroyRequestSchema,
      handler: forceDestroyEnvironment(environments, intents, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/environments/:envId/extend',
      operationId: 'extendEnvironment',
      summary: 'Extend environment',
      responses: { 200: EnvironmentDtoSchema },
      errors: [409, 422],
      permission: 'environments.extend',
      body: ExtendEnvironmentRequestSchema,
      handler: extendEnvironment(environments, intents, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/environments/:envId/reconcile',
      auth: 'session',
      operationId: 'reconcileEnvironment',
      summary: 'Reconcile environment',
      responses: { 202: ReconcileEnvironmentResponseSchema },
      errors: [409],
      permission: 'operations.reconcile',
      idempotent: true,
      handler: reconcileEnvironment(reconciles, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
