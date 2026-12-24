import type {
  CreateWebhookSubscriptionRequest,
  EventEnvelope,
  UpdateWebhookSubscriptionRequest,
  WebhookPingEnvelope,
} from '@cloudforge/contracts';
import { AppError, randomToken } from '@cloudforge/core';
import { appendAudit, createSecretBox } from '@cloudforge/db';
import type { DomainEventRow, WebhookDeliveryWithType, WebhookSubscriptionRow } from '@cloudforge/db';
import type { ServiceDeps } from '../deps.js';
import { assertCan } from '../domain/authz.js';
import type { AuthzSubject } from '../domain/authz.js';
import { assertWebhookUrlAllowed } from '../domain/ssrf.js';
import { actorOf, auditActor } from './audit-actor.js';

/** The prefix of every signing secret. It is part of the HMAC key. */
export const WEBHOOK_SECRET_PREFIX = 'whsec_';

export type WebhookSubscriptionService = {
  /** The secret is in this answer only. The URL is checked against the SSRF guard first. */
  create(
    orgId: string,
    subject: AuthzSubject,
    input: CreateWebhookSubscriptionRequest,
    opts?: { requestId?: string | null },
  ): Promise<{ subscription: WebhookSubscriptionRow; secret: string }>;
  list(orgId: string, subject: AuthzSubject): Promise<WebhookSubscriptionRow[]>;
  get(orgId: string, subject: AuthzSubject, id: string): Promise<WebhookSubscriptionRow>;
  /** Event types, description, and `status: 'active'` (re-enable, which resets the failure counter). */
  update(
    orgId: string,
    subject: AuthzSubject,
    id: string,
    patch: UpdateWebhookSubscriptionRequest,
  ): Promise<WebhookSubscriptionRow>;
  /** Deletes the deliveries and the subscription in one transaction. */
  delete(
    orgId: string,
    subject: AuthzSubject,
    id: string,
    opts?: { requestId?: string | null },
  ): Promise<void>;
  /** The previous secret is not kept. */
  rotateSecret(
    orgId: string,
    subject: AuthzSubject,
    id: string,
    opts?: { requestId?: string | null },
  ): Promise<{ secret: string }>;
  /** Queues a `cloudforge.ping` delivery. `409 CONFLICT` for a disabled subscription. */
  test(orgId: string, subject: AuthzSubject, id: string): Promise<{ deliveryId: string }>;
  listDeliveries(
    orgId: string,
    subject: AuthzSubject,
    id: string,
    q: {
      status: 'pending' | 'retrying' | 'succeeded' | 'abandoned' | null;
      after: { k: string; id: string } | null;
      take: number;
    },
  ): Promise<WebhookDeliveryWithType[]>;
};

const notFound = (): AppError => new AppError('NOT_FOUND', 'Webhook subscription not found.');

function creator(subject: AuthzSubject): { userId: string | null; apiKeyId: string | null } {
  const actor = actorOf(subject.principal);
  if (actor === null) throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
  if (actor.kind === 'user') return { userId: actor.userId, apiKeyId: null };
  if (actor.kind === 'api_key') return { userId: null, apiKeyId: actor.apiKeyId };
  throw new AppError('FORBIDDEN', 'Only a user or an API key can manage webhooks.');
}

function newSecret(): string {
  return `${WEBHOOK_SECRET_PREFIX}${randomToken(32)}`;
}

/**
 * Webhook subscription use cases (API.md section 12). The signing secret is sealed with the secret box and is returned
 * once, on create and on rotate. Audit rows carry the subscription id only, never the URL or the secret.
 */
export function createWebhookSubscriptionService(
  deps: ServiceDeps & {
    encryptionKey: Buffer;
    encryptionKeyVersion: number;
    allowLocalhost: boolean;
    /** Tests inject a resolver; production uses the system resolver. */
    resolve?: (host: string) => Promise<string[]>;
  },
): WebhookSubscriptionService {
  const { db, clock } = deps;
  const box = createSecretBox(deps.encryptionKey, deps.encryptionKeyVersion);

  return {
    async create(orgId, subject, input, opts) {
      assertCan(subject, 'webhooks.manage');
      const by = creator(subject);
      await assertWebhookUrlAllowed(input.url, {
        allowLocalhost: deps.allowLocalhost,
        ...(deps.resolve === undefined ? {} : { resolve: deps.resolve }),
      });
      const secret = newSecret();
      const subscription = await db.withTransaction(async (tx) => {
        const created = await tx.forOrg(orgId).webhooks.create({
          url: input.url,
          description: input.description === undefined || input.description === '' ? null : input.description,
          eventTypes: input.eventTypes,
          secretCiphertext: box.seal(secret),
          secretKeyVersion: deps.encryptionKeyVersion,
          createdByUserId: by.userId,
          createdByApiKeyId: by.apiKeyId,
        });
        await appendAudit(tx, {
          organizationId: orgId,
          actor: auditActor(
            by.userId === null
              ? { kind: 'api_key', apiKeyId: by.apiKeyId ?? '' }
              : { kind: 'user', userId: by.userId },
          ),
          action: 'webhook.subscription_created',
          target: { kind: 'webhook_subscription', id: created.id },
          outcome: 'success',
          requestId: opts?.requestId ?? null,
          metadata: { subscriptionId: created.id },
        });
        return created;
      });
      return { subscription, secret };
    },

    async list(orgId, subject) {
      assertCan(subject, 'webhooks.manage');
      return await db.forOrg(orgId).webhooks.list();
    },

    async get(orgId, subject, id) {
      assertCan(subject, 'webhooks.manage');
      const row = await db.forOrg(orgId).webhooks.get(id);
      if (row === null) throw notFound();
      return row;
    },

    async update(orgId, subject, id, patch) {
      assertCan(subject, 'webhooks.manage');
      const updated = await db.forOrg(orgId).webhooks.update(id, {
        ...(patch.eventTypes === undefined ? {} : { eventTypes: patch.eventTypes }),
        ...(patch.description === undefined
          ? {}
          : { description: patch.description === '' ? null : patch.description }),
        ...(patch.status === 'active' ? { reenable: true } : {}),
      });
      if (updated === null) throw notFound();
      return updated;
    },

    async delete(orgId, subject, id, opts) {
      assertCan(subject, 'webhooks.manage');
      const by = creator(subject);
      await db.withTransaction(async (tx) => {
        if (!(await tx.forOrg(orgId).webhooks.deleteWithDeliveries(id))) throw notFound();
        await appendAudit(tx, {
          organizationId: orgId,
          actor: auditActor(
            by.userId === null
              ? { kind: 'api_key', apiKeyId: by.apiKeyId ?? '' }
              : { kind: 'user', userId: by.userId },
          ),
          action: 'webhook.subscription_deleted',
          target: { kind: 'webhook_subscription', id },
          outcome: 'success',
          requestId: opts?.requestId ?? null,
          metadata: { subscriptionId: id },
        });
      });
    },

    async rotateSecret(orgId, subject, id, opts) {
      assertCan(subject, 'webhooks.manage');
      const by = creator(subject);
      const secret = newSecret();
      await db.withTransaction(async (tx) => {
        const sealed = box.seal(secret);
        if (!(await tx.forOrg(orgId).webhooks.setSecret(id, sealed, deps.encryptionKeyVersion)))
          throw notFound();
        await appendAudit(tx, {
          organizationId: orgId,
          actor: auditActor(
            by.userId === null
              ? { kind: 'api_key', apiKeyId: by.apiKeyId ?? '' }
              : { kind: 'user', userId: by.userId },
          ),
          action: 'webhook.secret_rotated',
          target: { kind: 'webhook_subscription', id },
          outcome: 'success',
          requestId: opts?.requestId ?? null,
          metadata: { subscriptionId: id },
        });
      });
      return { secret };
    },

    async test(orgId, subject, id) {
      assertCan(subject, 'webhooks.manage');
      const org = db.forOrg(orgId);
      const subscription = await org.webhooks.get(id);
      if (subscription === null) throw notFound();
      if (subscription.status !== 'active') {
        throw new AppError('CONFLICT', 'The webhook subscription is disabled.');
      }
      const delivery = await org.webhooks.createPing(id, clock.now());
      return { deliveryId: delivery.id };
    },

    async listDeliveries(orgId, subject, id, q) {
      assertCan(subject, 'webhooks.manage');
      const org = db.forOrg(orgId);
      if ((await org.webhooks.get(id)) === null) throw notFound();
      return await org.webhooks.listDeliveries(id, q.status, q.after, q.take);
    },
  };
}

/** The `EventEnvelope` of a stored event, as webhooks, SSE and the events API send it. */
export function eventEnvelopeOf(row: DomainEventRow): EventEnvelope {
  return {
    id: row.id,
    type: row.type as EventEnvelope['type'],
    schemaVersion: 1,
    source: 'cloudforge',
    organizationId: row.organizationId,
    sequence: Number(row.seq),
    subject: { kind: row.subjectKind as EventEnvelope['subject']['kind'], id: row.subjectId },
    environmentId: row.environmentId,
    correlationId: row.correlationId,
    causationId: row.causationId,
    occurredAt: row.occurredAt.toISOString(),
    data: row.data as EventEnvelope['data'],
  };
}

/** The body of the test delivery, built from the delivery row (nothing is stored in `domain_events`). */
export function pingEnvelopeOf(d: {
  organizationId: string;
  subscriptionId: string;
  eventId: string;
  createdAt: Date;
}): WebhookPingEnvelope {
  return {
    id: d.eventId,
    type: 'cloudforge.ping',
    schemaVersion: 1,
    source: 'cloudforge',
    organizationId: d.organizationId,
    sequence: 0,
    subject: { kind: 'webhook_subscription', id: d.subscriptionId },
    environmentId: null,
    correlationId: null,
    causationId: null,
    occurredAt: d.createdAt.toISOString(),
    data: { subscriptionId: d.subscriptionId },
  };
}
