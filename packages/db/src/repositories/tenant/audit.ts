import type { Client, AuditEventRow } from '../../types.js';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

/** Read access to the audit log of one organization. Rows are written with `appendAudit`. */
export function auditRepository(c: Client, organizationId: string) {
  return {
    /** Newest first. All filters are optional and combine with AND. */
    list(
      filter: { action?: string; actorId?: string; from?: Date; to?: Date; limit?: number } = {},
    ): Promise<AuditEventRow[]> {
      const occurredAt = {
        ...(filter.from === undefined ? {} : { gte: filter.from }),
        ...(filter.to === undefined ? {} : { lt: filter.to }),
      };
      return c.auditEvent.findMany({
        where: {
          organizationId,
          ...(filter.action === undefined ? {} : { action: filter.action }),
          ...(filter.actorId === undefined ? {} : { actorId: filter.actorId }),
          ...(Object.keys(occurredAt).length === 0 ? {} : { occurredAt }),
        },
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        take: Math.min(Math.max(filter.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT),
      });
    },
  };
}

export type AuditRepository = ReturnType<typeof auditRepository>;
