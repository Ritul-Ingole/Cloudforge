import { AuditEventDtoSchema, AuditEventsQuerySchema, pageSchema } from '@cloudforge/contracts';
import type { ApiDeps } from '../../deps.js';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import { listAuditEvents } from './handlers.js';

/**
 * Audit read API, for owners and admins (`audit.read`).
 *
 * @see docs/specs/API.md#6-organizations-and-administration
 */
export function auditRoutes(deps: ApiDeps): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/audit-events',
      auth: 'session',
      operationId: 'listAuditEvents',
      summary: 'List audit events',
      responses: { 200: pageSchema(AuditEventDtoSchema) },
      permission: 'audit.read',
      query: AuditEventsQuerySchema,
      handler: listAuditEvents(deps),
    }),
  ] as RouteDef<unknown, unknown>[];
}
