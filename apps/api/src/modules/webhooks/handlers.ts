import type { WebhookSubscriptionService } from '@cloudforge/application';
import type {
  CreateWebhookSubscriptionRequest,
  ListWebhookDeliveriesQuery,
  UpdateWebhookSubscriptionRequest,
} from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { Response } from 'express';
import { paginate } from '../../http/paginate.js';
import { noContent, respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { pathUuid } from '../../http/validate.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { toWebhookDeliveryDto, toWebhookSubscriptionDto } from './mappers.js';

function orgId(req: TypedRequest<unknown, unknown>): string {
  const org = req.ctx.org;
  if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
  return org.id;
}

const subscriptionId = (req: TypedRequest<unknown, unknown>): string =>
  pathUuid(req.params['subscriptionId'], 'subscriptionId');

/** `POST /v1/orgs/{orgId}/webhook-subscriptions`. The secret is in this answer only. */
export function createWebhookSubscription(webhooks: WebhookSubscriptionService, authz: Authorizer) {
  return async (
    req: TypedRequest<CreateWebhookSubscriptionRequest, unknown>,
    res: Response,
  ): Promise<void> => {
    const created = await authz.guard(req, 'webhooks.manage', async () =>
      webhooks.create(orgId(req), await authz.subject(req), req.body, { requestId: req.ctx.requestId }),
    );
    respond(res, 201, {
      subscription: toWebhookSubscriptionDto(created.subscription),
      secret: created.secret,
    });
  };
}

/** `GET /v1/orgs/{orgId}/webhook-subscriptions`. */
export function listWebhookSubscriptions(webhooks: WebhookSubscriptionService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const rows = await webhooks.list(orgId(req), await authz.subject(req));
    respond(res, 200, rows.map(toWebhookSubscriptionDto));
  };
}

/** `GET /v1/orgs/{orgId}/webhook-subscriptions/{subscriptionId}`. */
export function getWebhookSubscription(webhooks: WebhookSubscriptionService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const row = await webhooks.get(orgId(req), await authz.subject(req), subscriptionId(req));
    respond(res, 200, toWebhookSubscriptionDto(row));
  };
}

/** `PATCH /v1/orgs/{orgId}/webhook-subscriptions/{subscriptionId}`. */
export function updateWebhookSubscription(webhooks: WebhookSubscriptionService, authz: Authorizer) {
  return async (
    req: TypedRequest<UpdateWebhookSubscriptionRequest, unknown>,
    res: Response,
  ): Promise<void> => {
    const row = await webhooks.update(orgId(req), await authz.subject(req), subscriptionId(req), req.body);
    respond(res, 200, toWebhookSubscriptionDto(row));
  };
}

/** `DELETE /v1/orgs/{orgId}/webhook-subscriptions/{subscriptionId}`. */
export function deleteWebhookSubscription(webhooks: WebhookSubscriptionService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    await webhooks.delete(orgId(req), await authz.subject(req), subscriptionId(req), {
      requestId: req.ctx.requestId,
    });
    noContent(res);
  };
}

/** `POST /v1/orgs/{orgId}/webhook-subscriptions/{subscriptionId}/rotate-secret`. */
export function rotateWebhookSecret(webhooks: WebhookSubscriptionService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const rotated = await webhooks.rotateSecret(orgId(req), await authz.subject(req), subscriptionId(req), {
      requestId: req.ctx.requestId,
    });
    respond(res, 200, rotated);
  };
}

/** `POST /v1/orgs/{orgId}/webhook-subscriptions/{subscriptionId}/test`. */
export function testWebhookSubscription(webhooks: WebhookSubscriptionService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    respond(res, 202, await webhooks.test(orgId(req), await authz.subject(req), subscriptionId(req)));
  };
}

/** `GET /v1/orgs/{orgId}/webhook-subscriptions/{subscriptionId}/deliveries`, newest first. */
export function listWebhookDeliveries(webhooks: WebhookSubscriptionService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, ListWebhookDeliveriesQuery>, res: Response): Promise<void> => {
    const id = subscriptionId(req);
    const subject = await authz.subject(req);
    const page = await paginate({
      limit: req.query.limit,
      cursor: req.query.cursor,
      sort: { field: 'createdAt', dir: 'desc' },
      keyKind: 'iso-date',
      fetch: (after, take) =>
        webhooks.listDeliveries(orgId(req), subject, id, {
          status: req.query.status ?? null,
          after: after === null ? null : { k: String(after.k), id: after.id },
          take,
        }),
      keyOf: (row) => row.createdAt.toISOString(),
      idOf: (row) => row.id,
    });
    respond(res, 200, { items: page.items.map(toWebhookDeliveryDto), nextCursor: page.nextCursor });
  };
}
