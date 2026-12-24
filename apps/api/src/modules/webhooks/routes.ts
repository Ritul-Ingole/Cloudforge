import type { WebhookSubscriptionService } from '@cloudforge/application';
import {
  CreateWebhookSubscriptionRequestSchema,
  CreateWebhookSubscriptionResponseSchema,
  ListWebhookDeliveriesQuerySchema,
  RotateWebhookSecretResponseSchema,
  TestWebhookResponseSchema,
  UpdateWebhookSubscriptionRequestSchema,
  WebhookDeliveryDtoSchema,
  WebhookSubscriptionDtoSchema,
  pageSchema,
} from '@cloudforge/contracts';
import { z } from 'zod';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import {
  createWebhookSubscription,
  deleteWebhookSubscription,
  getWebhookSubscription,
  listWebhookDeliveries,
  listWebhookSubscriptions,
  rotateWebhookSecret,
  testWebhookSubscription,
  updateWebhookSubscription,
} from './handlers.js';

/**
 * Webhook subscriptions. A session of an owner or admin, or an API key with the `webhooks:manage` scope, can use these.
 *
 * @see docs/specs/API.md#12-webhook-subscriptions
 */
export function webhookRoutes(
  webhooks: WebhookSubscriptionService,
  authz: Authorizer,
): RouteDef<unknown, unknown>[] {
  const base = '/v1/orgs/:orgId/webhook-subscriptions';
  return [
    route({
      method: 'post',
      path: base,
      operationId: 'createWebhookSubscription',
      summary: 'Create webhook subscription',
      responses: { 201: CreateWebhookSubscriptionResponseSchema },
      errors: [422],
      permission: 'webhooks.manage',
      idempotent: true,
      shownOnce: ['secret'],
      body: CreateWebhookSubscriptionRequestSchema,
      handler: createWebhookSubscription(webhooks, authz),
    }),
    route({
      method: 'get',
      path: base,
      operationId: 'listWebhookSubscriptions',
      summary: 'List webhook subscriptions',
      responses: { 200: z.array(WebhookSubscriptionDtoSchema) },
      permission: 'webhooks.manage',
      handler: listWebhookSubscriptions(webhooks, authz),
    }),
    route({
      method: 'get',
      path: `${base}/:subscriptionId`,
      operationId: 'getWebhookSubscription',
      summary: 'Get webhook subscription',
      responses: { 200: WebhookSubscriptionDtoSchema },
      permission: 'webhooks.manage',
      handler: getWebhookSubscription(webhooks, authz),
    }),
    route({
      method: 'patch',
      path: `${base}/:subscriptionId`,
      operationId: 'updateWebhookSubscription',
      summary: 'Update webhook subscription',
      responses: { 200: WebhookSubscriptionDtoSchema },
      permission: 'webhooks.manage',
      body: UpdateWebhookSubscriptionRequestSchema,
      handler: updateWebhookSubscription(webhooks, authz),
    }),
    route({
      method: 'delete',
      path: `${base}/:subscriptionId`,
      operationId: 'deleteWebhookSubscription',
      summary: 'Delete webhook subscription',
      responses: { 204: null },
      permission: 'webhooks.manage',
      handler: deleteWebhookSubscription(webhooks, authz),
    }),
    route({
      method: 'post',
      path: `${base}/:subscriptionId/rotate-secret`,
      operationId: 'rotateWebhookSecret',
      summary: 'Rotate webhook secret',
      responses: { 200: RotateWebhookSecretResponseSchema },
      permission: 'webhooks.manage',
      shownOnce: ['secret'],
      handler: rotateWebhookSecret(webhooks, authz),
    }),
    route({
      method: 'post',
      path: `${base}/:subscriptionId/test`,
      operationId: 'testWebhookSubscription',
      summary: 'Test webhook subscription',
      responses: { 202: TestWebhookResponseSchema },
      errors: [409],
      permission: 'webhooks.manage',
      handler: testWebhookSubscription(webhooks, authz),
    }),
    route({
      method: 'get',
      path: `${base}/:subscriptionId/deliveries`,
      operationId: 'listWebhookDeliveries',
      summary: 'List webhook deliveries',
      responses: { 200: pageSchema(WebhookDeliveryDtoSchema) },
      permission: 'webhooks.manage',
      query: ListWebhookDeliveriesQuerySchema,
      handler: listWebhookDeliveries(webhooks, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
