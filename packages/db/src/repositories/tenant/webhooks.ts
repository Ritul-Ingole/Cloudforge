import { newId } from '@cloudforge/core';
import type { Client, WebhookDeliveryRow, WebhookSubscriptionRow } from '../../types.js';

/** A delivery with the type of its event, for the deliveries list. */
export type WebhookDeliveryWithType = WebhookDeliveryRow & { eventType: string };

export type FailureOutcome = { consecutiveFailures: number; disabledNow: boolean };

export type DeliveryResult = {
  status: 'succeeded' | 'retrying' | 'abandoned';
  /** Null when the delivery is finished. */
  nextAttemptAt: Date | null;
  lastStatusCode: number | null;
  lastError: string | null;
  deliveredAt: Date | null;
  /** True when this result counts as one attempt. */
  countsAsAttempt: boolean;
};

/**
 * Webhook subscriptions and their deliveries for one organization (EVENTS.md section 6). Every write of the
 * dispatcher goes through here with `forOrg`, so a row of another organization cannot be touched.
 */
export function webhooksRepository(c: Client, organizationId: string) {
  return {
    /**
     * Inserts an active subscription. `created_at` comes from the database default, not from a caller's clock: the
     * dispatcher compares it with the `occurred_at` of events, which the database also stamps.
     */
    async create(input: {
      url: string;
      description: string | null;
      eventTypes: string[];
      secretCiphertext: Buffer;
      secretKeyVersion: number;
      createdByUserId: string | null;
      createdByApiKeyId: string | null;
    }): Promise<WebhookSubscriptionRow> {
      const id = newId();
      await c.$executeRaw`
        INSERT INTO webhook_subscriptions
          (id, organization_id, url, description, secret_ciphertext, secret_key_version, event_types, status,
           consecutive_failures, created_by_user_id, created_by_api_key_id, updated_at)
        VALUES
          (${id}::uuid, ${organizationId}::uuid, ${input.url}, ${input.description}, ${input.secretCiphertext},
           ${input.secretKeyVersion}, ${input.eventTypes}::text[], 'active'::"WebhookSubscriptionStatus", 0,
           ${input.createdByUserId}::uuid, ${input.createdByApiKeyId}::uuid, now())`;
      return c.webhookSubscription.findUniqueOrThrow({
        where: { organizationId_id: { organizationId, id } },
      });
    },
    get(id: string): Promise<WebhookSubscriptionRow | null> {
      return c.webhookSubscription.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },
    list(): Promise<WebhookSubscriptionRow[]> {
      return c.webhookSubscription.findMany({
        where: { organizationId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
    },
    async update(
      id: string,
      patch: { eventTypes?: string[]; description?: string | null; reenable?: boolean },
    ): Promise<WebhookSubscriptionRow | null> {
      const result = await c.webhookSubscription.updateMany({
        where: { organizationId, id },
        data: {
          ...(patch.eventTypes === undefined ? {} : { eventTypes: patch.eventTypes }),
          ...(patch.description === undefined ? {} : { description: patch.description }),
          ...(patch.reenable === true ? { status: 'active', consecutiveFailures: 0, disabledAt: null } : {}),
        },
      });
      return result.count === 1 ? this.get(id) : null;
    },
    async setSecret(id: string, secretCiphertext: Buffer, secretKeyVersion: number): Promise<boolean> {
      const result = await c.webhookSubscription.updateMany({
        where: { organizationId, id },
        data: { secretCiphertext: new Uint8Array(secretCiphertext), secretKeyVersion },
      });
      return result.count === 1;
    },
    /** Deletes the deliveries first, then the subscription (the foreign key restricts). Run it in a transaction. */
    async deleteWithDeliveries(id: string): Promise<boolean> {
      await c.webhookDelivery.deleteMany({ where: { organizationId, subscriptionId: id } });
      const result = await c.webhookSubscription.deleteMany({ where: { organizationId, id } });
      return result.count === 1;
    },
    /** A success clears the consecutive-failure counter. */
    async recordSuccess(id: string): Promise<void> {
      await c.$executeRaw`
        UPDATE webhook_subscriptions SET consecutive_failures = 0, updated_at = now()
         WHERE id = ${id}::uuid AND organization_id = ${organizationId}::uuid AND consecutive_failures <> 0`;
    },
    /**
     * Counts one failed attempt with an atomic increment. The attempt that reaches `threshold` on an active
     * subscription disables it (`disabledNow` is true for that one call only).
     */
    async recordFailure(id: string, threshold: number, at: Date): Promise<FailureOutcome | null> {
      const rows = await c.$queryRaw<{ failures: number; was_active: boolean; now_disabled: boolean }[]>`
        WITH before AS (
          SELECT status FROM webhook_subscriptions
           WHERE id = ${id}::uuid AND organization_id = ${organizationId}::uuid FOR UPDATE
        )
        UPDATE webhook_subscriptions s
           SET consecutive_failures = s.consecutive_failures + 1,
               status = CASE WHEN s.status = 'active' AND s.consecutive_failures + 1 >= ${threshold}
                             THEN 'disabled'::"WebhookSubscriptionStatus" ELSE s.status END,
               disabled_at = CASE WHEN s.status = 'active' AND s.consecutive_failures + 1 >= ${threshold}
                                  THEN ${at}::timestamptz ELSE s.disabled_at END,
               updated_at = now()
          FROM before
         WHERE s.id = ${id}::uuid AND s.organization_id = ${organizationId}::uuid
        RETURNING s.consecutive_failures AS failures,
                  (before.status = 'active') AS was_active,
                  (s.status = 'disabled') AS now_disabled`;
      const row = rows[0];
      if (row === undefined) return null;
      return { consecutiveFailures: row.failures, disabledNow: row.was_active && row.now_disabled };
    },

    /** Creates pending deliveries; a pair that exists is skipped. Returns how many rows were new. */
    async createDeliveries(
      rows: { subscriptionId: string; eventId: string; eventSeq: bigint; nextAttemptAt: Date }[],
    ): Promise<number> {
      if (rows.length === 0) return 0;
      const result = await c.webhookDelivery.createMany({
        data: rows.map((r) => ({
          id: newId(),
          organizationId,
          subscriptionId: r.subscriptionId,
          eventId: r.eventId,
          eventSeq: r.eventSeq,
          status: 'pending' as const,
          nextAttemptAt: r.nextAttemptAt,
        })),
        skipDuplicates: true,
      });
      return result.count;
    },
    /** The test delivery: `eventSeq` 0 marks it as `cloudforge.ping`. */
    createPing(subscriptionId: string, nextAttemptAt: Date): Promise<WebhookDeliveryRow> {
      return c.webhookDelivery.create({
        data: {
          id: newId(),
          organizationId,
          subscriptionId,
          eventId: newId(),
          eventSeq: 0n,
          status: 'pending',
          nextAttemptAt,
        },
      });
    },
    getDelivery(id: string): Promise<WebhookDeliveryRow | null> {
      return c.webhookDelivery.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },
    /** Pushes a due delivery's `next_attempt_at` to `leaseUntil` (the claim). False when it is no longer open. */
    async lease(id: string, leaseUntil: Date): Promise<boolean> {
      const result = await c.webhookDelivery.updateMany({
        where: { organizationId, id, status: { in: ['pending', 'retrying'] } },
        data: { nextAttemptAt: leaseUntil },
      });
      return result.count === 1;
    },
    /**
     * Writes the result of one send. It applies only while the row is still claimed: open, and `next_attempt_at`
     * equal to the lease this worker set. Returns false when another worker or a lease expiry got there first.
     */
    async recordResult(id: string, claimedUntil: Date, r: DeliveryResult): Promise<boolean> {
      const count = await c.$executeRaw`
        UPDATE webhook_deliveries
           SET status = ${r.status}::"WebhookDeliveryStatus",
               attempt_count = attempt_count + ${r.countsAsAttempt ? 1 : 0},
               next_attempt_at = ${r.nextAttemptAt}::timestamptz,
               last_status_code = ${r.lastStatusCode},
               last_error = ${r.lastError},
               delivered_at = ${r.deliveredAt}::timestamptz
         WHERE id = ${id}::uuid AND organization_id = ${organizationId}::uuid
           AND status IN ('pending', 'retrying') AND next_attempt_at = ${claimedUntil}::timestamptz`;
      return count === 1;
    },
    /** Newest first. The event type comes from `domain_events`; `eventSeq` 0 is the test event. */
    async listDeliveries(
      subscriptionId: string,
      status: WebhookDeliveryRow['status'] | null,
      after: { k: string; id: string } | null,
      take: number,
    ): Promise<WebhookDeliveryWithType[]> {
      const rows = await c.$queryRaw<
        {
          id: string;
          event_id: string;
          event_seq: bigint;
          status: WebhookDeliveryRow['status'];
          attempt_count: number;
          next_attempt_at: Date | null;
          last_status_code: number | null;
          last_error: string | null;
          created_at: Date;
          delivered_at: Date | null;
          event_type: string | null;
        }[]
      >`
        SELECT d.id::text AS id, d.event_id::text AS event_id, d.event_seq, d.status::text AS status,
               d.attempt_count, d.next_attempt_at, d.last_status_code, d.last_error, d.created_at, d.delivered_at,
               e.type AS event_type
          FROM webhook_deliveries d
          LEFT JOIN domain_events e ON e.id = d.event_id
         WHERE d.organization_id = ${organizationId}::uuid AND d.subscription_id = ${subscriptionId}::uuid
           AND (${status}::text IS NULL OR d.status::text = ${status}::text)
           AND (${after?.k ?? null}::timestamptz IS NULL
                OR d.created_at < ${after?.k ?? null}::timestamptz
                OR (d.created_at = ${after?.k ?? null}::timestamptz AND d.id < ${after?.id ?? null}::uuid))
         ORDER BY d.created_at DESC, d.id DESC
         LIMIT ${take}`;
      return rows.map((r) => ({
        id: r.id,
        organizationId,
        subscriptionId,
        eventId: r.event_id,
        eventSeq: r.event_seq,
        status: r.status,
        attemptCount: r.attempt_count,
        nextAttemptAt: r.next_attempt_at,
        lastStatusCode: r.last_status_code,
        lastError: r.last_error,
        createdAt: r.created_at,
        deliveredAt: r.delivered_at,
        eventType: r.event_seq === 0n ? 'cloudforge.ping' : (r.event_type ?? 'unknown'),
      }));
    },
  };
}

export type WebhooksRepository = ReturnType<typeof webhooksRepository>;
