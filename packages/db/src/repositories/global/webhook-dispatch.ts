import type { Client, DomainEventRow } from '../../types.js';

export type ActiveSubscriptionRef = {
  id: string;
  organizationId: string;
  eventTypes: string[];
  createdAt: Date;
};

export type DueDeliveryRef = {
  id: string;
  organizationId: string;
  subscriptionId: string;
  eventId: string;
  eventSeq: bigint;
  attemptCount: number;
  createdAt: Date;
};

/** Events this long before the cursor event are read again, because a lower sequence may commit late. */
export const FANOUT_LOOKBACK_MS = 60_000;

/**
 * Cross-organization reads for the webhook dispatcher. Everything here only reads; the inserts of deliveries, the
 * results, the counters and the audit rows go through `forOrg(row.organizationId)`.
 *
 * @see docs/architecture/adr/ADR-0005-multi-tenancy.md
 */
export function webhookDispatchRepository(c: Client) {
  return {
    async activeSubscriptions(): Promise<ActiveSubscriptionRef[]> {
      const rows = await c.webhookSubscription.findMany({
        where: { status: 'active' },
        select: { id: true, organizationId: true, eventTypes: true, createdAt: true },
      });
      return rows;
    },
    /** `occurred_at` of the event with this sequence, or null when it is gone. */
    async occurredAtOf(seq: bigint): Promise<Date | null> {
      const row = await c.domainEvent.findUnique({ where: { seq }, select: { occurredAt: true } });
      return row?.occurredAt ?? null;
    },
    /**
     * New events (`seq > afterSeq`) in sequence order, plus, when the cursor event still exists (`anchor`), the events
     * with a lower sequence from the lookback window before it. Both parts are capped.
     */
    async eventsForFanout(opts: {
      afterSeq: bigint;
      anchor: Date | null;
      take: number;
    }): Promise<DomainEventRow[]> {
      const fresh = await c.domainEvent.findMany({
        where: { seq: { gt: opts.afterSeq } },
        orderBy: { seq: 'asc' },
        take: opts.take,
      });
      if (opts.anchor === null) return fresh;
      const late = await c.domainEvent.findMany({
        where: {
          seq: { lte: opts.afterSeq },
          occurredAt: { gte: new Date(opts.anchor.getTime() - FANOUT_LOOKBACK_MS) },
        },
        orderBy: { seq: 'asc' },
        take: opts.take,
      });
      return [...late, ...fresh];
    },
    /**
     * Locks up to `limit` open deliveries that are due at `now` (the caller's clock, never the database's), oldest
     * first, of active subscriptions, with `FOR UPDATE SKIP LOCKED`. The locks last until the transaction ends. Run it
     * in a transaction and lease the rows there.
     */
    async dueDeliveries(now: Date, limit: number): Promise<DueDeliveryRef[]> {
      const rows = await c.$queryRaw<
        {
          id: string;
          organization_id: string;
          subscription_id: string;
          event_id: string;
          event_seq: bigint;
          attempt_count: number;
          created_at: Date;
        }[]
      >`
        SELECT d.id::text AS id, d.organization_id::text AS organization_id, d.subscription_id::text AS subscription_id,
               d.event_id::text AS event_id, d.event_seq, d.attempt_count, d.created_at
          FROM webhook_deliveries d
          JOIN webhook_subscriptions s ON s.id = d.subscription_id AND s.organization_id = d.organization_id
         WHERE d.status IN ('pending', 'retrying') AND d.next_attempt_at <= ${now}::timestamptz AND s.status = 'active'
         ORDER BY d.created_at, d.id
         LIMIT ${limit}
           FOR UPDATE OF d SKIP LOCKED`;
      return rows.map((r) => ({
        id: r.id,
        organizationId: r.organization_id,
        subscriptionId: r.subscription_id,
        eventId: r.event_id,
        eventSeq: r.event_seq,
        attemptCount: r.attempt_count,
        createdAt: r.created_at,
      }));
    },
  };
}

export type WebhookDispatchRepository = ReturnType<typeof webhookDispatchRepository>;
