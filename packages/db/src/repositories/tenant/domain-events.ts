import type { Client, DomainEventRow } from '../../types.js';

/** Replay reads events this long before the anchor event, to catch lower sequences that committed late. */
export const REPLAY_LOOKBACK_MS = 15_000;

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
    /** One event of this organization by sequence, or null (unknown, aged out, or another organization's). */
    getBySeq(seq: bigint): Promise<DomainEventRow | null> {
      return c.domainEvent.findFirst({ where: { organizationId, seq } });
    },
    /**
     * Events a reconnecting stream may have missed, oldest first, never the anchor itself. With the anchor
     * event found: `seq > lastSeq`, plus lower sequences whose `occurredAt` is within the lookback before the
     * anchor's (they may have committed after the anchor). Without it: plain `seq > lastSeq`. `environmentId`
     * narrows both. The caller asks for one more than its cap to detect an overflow.
     *
     * @see docs/specs/EVENTS.md#5-sse-consumption
     */
    async replay(
      lastSeq: bigint,
      opts: { environmentId?: string | null; take: number },
    ): Promise<DomainEventRow[]> {
      const anchor = await c.domainEvent.findFirst({
        where: { organizationId, seq: lastSeq },
        select: { occurredAt: true },
      });
      const after = { seq: { gt: lastSeq } };
      const since =
        anchor === null
          ? null
          : {
              seq: { lt: lastSeq },
              occurredAt: { gte: new Date(anchor.occurredAt.getTime() - REPLAY_LOOKBACK_MS) },
            };
      return c.domainEvent.findMany({
        where: {
          organizationId,
          ...(opts.environmentId == null ? {} : { environmentId: opts.environmentId }),
          ...(since === null ? after : { OR: [after, since] }),
        },
        orderBy: { seq: 'asc' },
        take: opts.take,
      });
    },
  };
}

export type DomainEventsRepository = ReturnType<typeof domainEventsRepository>;
