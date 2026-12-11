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
    async markStatus(
      id: string,
      status: InboundWebhookDeliveryRow['status'],
      processedAt: Date,
      errorCode?: string,
    ): Promise<InboundWebhookDeliveryRow | null> {
      const rows = await c.inboundWebhookDelivery.updateManyAndReturn({
        where: { id },
        data: { status, processedAt, ...(errorCode === undefined ? {} : { errorCode }) },
      });
      return rows[0] ?? null;
    },
  };
}

export type InboundWebhooksRepository = ReturnType<typeof inboundWebhooksRepository>;
