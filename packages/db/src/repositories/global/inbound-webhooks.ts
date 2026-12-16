import { newId } from '@cloudforge/core';
import type { Prisma } from '../../generated/prisma/client.js';
import type { Client, InboundWebhookDeliveryRow } from '../../types.js';

/** Inbound provider deliveries, unique per `(provider, deliveryId)` so retries are recognised. */
export function inboundWebhooksRepository(c: Client) {
  return {
    /** Rejects with a unique-constraint error when the delivery was already recorded. */
    create(
      input: Omit<Prisma.InboundWebhookDeliveryUncheckedCreateInput, 'id'>,
    ): Promise<InboundWebhookDeliveryRow> {
      return c.inboundWebhookDelivery.create({ data: { id: newId(), ...input } });
    },
    findByDelivery(provider: string, deliveryId: string): Promise<InboundWebhookDeliveryRow | null> {
      return c.inboundWebhookDelivery.findUnique({
        where: { provider_deliveryId: { provider, deliveryId } },
      });
    },
    /**
     * Takes a `failed` delivery back for another attempt (a GitHub redelivery reuses the delivery ID).
     * Only one caller wins: the update matches while the status is still `failed`, so a concurrent
     * second claim waits for the first transaction and then matches nothing. Returns false if lost.
     */
    async reclaimFailed(
      id: string,
      data: { event: string; action: string | null; organizationId: string | null; payloadDigest: string },
    ): Promise<boolean> {
      const result = await c.inboundWebhookDelivery.updateMany({
        where: { id, status: 'failed' },
        data: { ...data, status: 'received', errorCode: null, processedAt: null },
      });
      return result.count === 1;
    },
    async markStatus(
      id: string,
      status: InboundWebhookDeliveryRow['status'],
      processedAt: Date,
      errorCode?: string,
      organizationId?: string | null,
    ): Promise<InboundWebhookDeliveryRow | null> {
      const rows = await c.inboundWebhookDelivery.updateManyAndReturn({
        where: { id },
        data: {
          status,
          processedAt,
          ...(errorCode === undefined ? {} : { errorCode }),
          ...(organizationId == null ? {} : { organizationId }),
        },
      });
      return rows[0] ?? null;
    },
  };
}

export type InboundWebhooksRepository = ReturnType<typeof inboundWebhooksRepository>;
