import type { EnvironmentService, OperationService } from '@cloudforge/application';
import {
  ListOperationLogsQuerySchema,
  ListOperationsQuerySchema,
  OperationDtoSchema,
  OperationLogsResponseSchema,
  RetryOperationResponseSchema,
  StreamQuerySchema,
  pageSchema,
} from '@cloudforge/contracts';
import type { Db } from '@cloudforge/db';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import type { SseHub } from '../../sse/hub.js';
import { cancelOperation, getOperation, listOperations, retryOperation } from './handlers.js';
import { getOperationLogs } from './logs.js';
import { streamEvents } from './stream.js';

/** @see docs/specs/API.md#10-operations-logs-and-streaming */
export function operationRoutes(
  operations: OperationService,
  environments: EnvironmentService,
  stream: { hub: SseHub; db: Db; logger: { error(obj: unknown, msg: string): void } },
  authz: Authorizer,
): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/operations',
      operationId: 'listOperations',
      summary: 'List operations',
      responses: { 200: pageSchema(OperationDtoSchema) },
      permission: 'operations.read',
      query: ListOperationsQuerySchema,
      handler: listOperations(operations, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/operations/:operationId',
      operationId: 'getOperation',
      summary: 'Get operation',
      responses: { 200: OperationDtoSchema },
      permission: 'operations.read',
      handler: getOperation(operations, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/operations/:operationId/logs',
      operationId: 'getOperationLogs',
      summary: 'Get operation logs',
      responses: { 200: OperationLogsResponseSchema },
      permission: 'operations.read',
      query: ListOperationLogsQuerySchema,
      handler: getOperationLogs(operations, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/stream',
      operationId: 'streamEvents',
      summary: 'Stream events',
      responses: { 200: { stream: 'text/event-stream' } },
      errors: [429],
      permission: 'environments.read',
      query: StreamQuerySchema,
      handler: streamEvents(stream.hub, environments, authz, stream.db, stream.logger),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/operations/:operationId/cancel',
      operationId: 'cancelOperation',
      summary: 'Cancel operation',
      responses: { 200: OperationDtoSchema },
      errors: [409],
      permission: 'operations.cancel',
      handler: cancelOperation(operations, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/operations/:operationId/retry',
      operationId: 'retryOperation',
      summary: 'Retry operation',
      responses: { 202: RetryOperationResponseSchema },
      errors: [409],
      permission: 'operations.retry',
      idempotent: true,
      handler: retryOperation(operations, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
