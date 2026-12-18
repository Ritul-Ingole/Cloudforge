import type { Client, DomainEventRow } from '../../types.js';

/** Domain events of one organization (read side). Writes go through `recordDomainEvent`. Created by CF-042. */
export function domainEventsRepository(c: Client, organizationId: string) {
  return {
    /** Events of one environment with `seq > afterSeq`, oldest first. */
    listByEnvironment(environmentId: string, afterSeq: bigint, take: number): Promise<DomainEventRow[]> {
      return c.domainEvent.findMany({
        where: { organizationId, environmentId, seq: { gt: afterSeq } },
        orderBy: { seq: 'asc' },
        take,
      });
    },
  };
}

export type DomainEventsRepository = ReturnType<typeof domainEventsRepository>;
