import type { WebhookDeliveryDto, WebhookSubscriptionDto } from '@cloudforge/contracts';
import type { WebhookDeliveryWithType, WebhookSubscriptionRow } from '@cloudforge/db';

/** The sealed secret, its key version and the creator are never copied. */
export function toWebhookSubscriptionDto(row: WebhookSubscriptionRow): WebhookSubscriptionDto {
  return {
    id: row.id,
    url: row.url,
    description: row.description,
    eventTypes: row.eventTypes,
    status: row.status,
    consecutiveFailures: row.consecutiveFailures,
    createdAt: row.createdAt.toISOString(),
    disabledAt: row.disabledAt?.toISOString() ?? null,
  };
}

export function toWebhookDeliveryDto(row: WebhookDeliveryWithType): WebhookDeliveryDto {
  return {
    id: row.id,
    eventId: row.eventId,
    eventType: row.eventType,
    status: row.status,
    attemptCount: row.attemptCount,
    nextAttemptAt: row.nextAttemptAt?.toISOString() ?? null,
    lastStatusCode: row.lastStatusCode,
    lastError: row.lastError,
    createdAt: row.createdAt.toISOString(),
    deliveredAt: row.deliveredAt?.toISOString() ?? null,
  };
}
