import type { OperationService } from '@cloudforge/application';
import { ListOperationsQuerySchema } from '@cloudforge/contracts';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { cancelOperation, getOperation, listOperations, retryOperation } from './handlers.js';

/** Logs and the event stream arrive with CF-055. @see docs/specs/API.md#10-operations-logs-and-streaming */
export function operationRoutes(
  operations: OperationService,
  authz: Authorizer,
): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/operations',
      permission: 'operations.read',
      query: ListOperationsQuerySchema,
      handler: listOperations(operations, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/operations/:operationId',
      permission: 'operations.read',
      handler: getOperation(operations, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/operations/:operationId/cancel',
      permission: 'operations.cancel',
      handler: cancelOperation(operations, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/operations/:operationId/retry',
      permission: 'operations.retry',
      idempotent: true,
      handler: retryOperation(operations, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
