import { z } from 'zod';
import { IsoDateTimeSchema, UuidSchema } from '../common.js';
import { EVENT_TYPES } from '../events.js';
import { PageQuerySchema } from '../pagination.js';

/**
 * Webhook subscriptions and deliveries (API.md section 12, EVENTS.md section 6).
 *
 * @see docs/specs/API.md#12-webhook-subscriptions
 */

/** The event type of the test delivery. It is not a stored event, so it is not in `EVENT_TYPES`. */
export const WEBHOOK_PING_TYPE = 'cloudforge.ping';

/** A catalog event type or `*` for all of them. The ping type cannot be subscribed to. */
export const WebhookEventTypeSchema = z.union([z.literal('*'), z.enum(EVENT_TYPES as [string, ...string[]])]);

const eventTypesSchema = z
  .array(WebhookEventTypeSchema)
  .min(1)
  .max(30)
  .refine((types) => new Set(types).size === types.length, 'eventTypes must not repeat');

export const CreateWebhookSubscriptionRequestSchema = z.strictObject({
  url: z.string().min(1).max(500),
  eventTypes: eventTypesSchema,
  description: z.string().trim().max(200).optional(),
});
export type CreateWebhookSubscriptionRequest = z.infer<typeof CreateWebhookSubscriptionRequestSchema>;

/** The URL cannot change. `status` can only move a disabled subscription back to `active`. */
export const UpdateWebhookSubscriptionRequestSchema = z
  .strictObject({
    eventTypes: eventTypesSchema.optional(),
    description: z.string().trim().max(200).nullable().optional(),
    status: z.literal('active').optional(),
  })
  .refine((body) => Object.keys(body).length > 0, { error: 'at least one field is required' });
export type UpdateWebhookSubscriptionRequest = z.infer<typeof UpdateWebhookSubscriptionRequestSchema>;

export const WebhookSubscriptionDtoSchema = z.strictObject({
  id: UuidSchema,
  url: z.string(),
  description: z.string().nullable(),
  eventTypes: z.array(z.string()),
  status: z.enum(['active', 'disabled']),
  consecutiveFailures: z.number().int().min(0),
  createdAt: IsoDateTimeSchema,
  disabledAt: IsoDateTimeSchema.nullable(),
});
export type WebhookSubscriptionDto = z.infer<typeof WebhookSubscriptionDtoSchema>;

/** The only answers that carry the signing secret. It is shown once. */
export const CreateWebhookSubscriptionResponseSchema = z.strictObject({
  subscription: WebhookSubscriptionDtoSchema,
  secret: z.string(),
});
export type CreateWebhookSubscriptionResponse = z.infer<typeof CreateWebhookSubscriptionResponseSchema>;

export const RotateWebhookSecretResponseSchema = z.strictObject({ secret: z.string() });
export type RotateWebhookSecretResponse = z.infer<typeof RotateWebhookSecretResponseSchema>;

export const TestWebhookResponseSchema = z.strictObject({ deliveryId: UuidSchema });
export type TestWebhookResponse = z.infer<typeof TestWebhookResponseSchema>;

export const WEBHOOK_DELIVERY_STATUSES = ['pending', 'retrying', 'succeeded', 'abandoned'] as const;

export const WebhookDeliveryDtoSchema = z.strictObject({
  id: UuidSchema,
  eventId: UuidSchema,
  eventType: z.string(),
  status: z.enum(WEBHOOK_DELIVERY_STATUSES),
  attemptCount: z.number().int().min(0),
  nextAttemptAt: IsoDateTimeSchema.nullable(),
  lastStatusCode: z.number().int().nullable(),
  lastError: z.string().nullable(),
  createdAt: IsoDateTimeSchema,
  deliveredAt: IsoDateTimeSchema.nullable(),
});
export type WebhookDeliveryDto = z.infer<typeof WebhookDeliveryDtoSchema>;

export const ListWebhookDeliveriesQuerySchema = PageQuerySchema.extend({
  cursor: z.string().min(1).max(512).optional(),
  status: z.enum(WEBHOOK_DELIVERY_STATUSES).optional(),
});
export type ListWebhookDeliveriesQuery = z.infer<typeof ListWebhookDeliveriesQuerySchema>;

/**
 * The body of the test delivery. It has the shape of an `EventEnvelope`, with `sequence` 0 and a subject of kind
 * `webhook_subscription`. It is never stored in `domain_events`; `id` is the delivery's `eventId` and `occurredAt` is
 * the delivery's `createdAt`.
 */
export const WebhookPingEnvelopeSchema = z.strictObject({
  id: UuidSchema,
  type: z.literal(WEBHOOK_PING_TYPE),
  schemaVersion: z.literal(1),
  source: z.literal('cloudforge'),
  organizationId: UuidSchema,
  sequence: z.literal(0),
  subject: z.strictObject({ kind: z.literal('webhook_subscription'), id: UuidSchema }),
  environmentId: z.null(),
  correlationId: z.null(),
  causationId: z.null(),
  occurredAt: IsoDateTimeSchema,
  data: z.strictObject({ subscriptionId: UuidSchema }),
});
export type WebhookPingEnvelope = z.infer<typeof WebhookPingEnvelopeSchema>;
