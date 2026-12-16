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

    /**
     * One page, newest first, ordered by `(occurredAt desc, id desc)`. `after` is the last row of the
     * previous page; rows that share its exact timestamp are split by `id`, so none is skipped or
     * repeated. Filters are the same as {@link list}.
     */
    listPage(
      filter: { action?: string; actorId?: string; from?: Date; to?: Date },
      page: { after: { occurredAt: Date; id: string } | null; take: number },
    ): Promise<AuditEventRow[]> {
      const occurredAt = {
        ...(filter.from === undefined ? {} : { gte: filter.from }),
        ...(filter.to === undefined ? {} : { lt: filter.to }),
      };
      const { after } = page;
      return c.auditEvent.findMany({
        where: {
          organizationId,
          ...(filter.action === undefined ? {} : { action: filter.action }),
          ...(filter.actorId === undefined ? {} : { actorId: filter.actorId }),
          ...(Object.keys(occurredAt).length === 0 ? {} : { occurredAt }),
          ...(after === null
            ? {}
            : {
                OR: [
                  { occurredAt: { lt: after.occurredAt } },
                  { occurredAt: after.occurredAt, id: { lt: after.id } },
                ],
              }),
        },
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        take: Math.min(Math.max(page.take, 1), MAX_LIMIT),
      });
    },
  };
}

export type AuditRepository = ReturnType<typeof auditRepository>;
