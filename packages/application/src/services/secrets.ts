import { NON_TERMINAL_PLAN_STATUSES } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import { appendAudit, createSecretBox } from '@cloudforge/db';
import type { ServiceDeps } from '../deps.js';
import { assertCan } from '../domain/authz.js';
import type { AuthzSubject } from '../domain/authz.js';
import { actorOf, auditActor } from './audit-actor.js';

/** The only scope the API touches. Environment-scoped secrets belong to the worker. */
const ORG_SCOPE = 'org';

export type SecretMeta = { name: string; createdAt: Date; updatedAt: Date };

export type SecretService = {
  /** Names and timestamps of org secrets. Needs `secrets.read_names`. */
  list(orgId: string, subject: AuthzSubject): Promise<SecretMeta[]>;
  /** Seals and stores the value. The value is never returned, logged or audited. */
  put(
    orgId: string,
    subject: AuthzSubject,
    name: string,
    value: string,
    opts?: { requestId?: string | null },
  ): Promise<SecretMeta>;
  /** `404` if missing, `409 CONFLICT` when a non-terminal plan references the secret. */
  delete(
    orgId: string,
    subject: AuthzSubject,
    name: string,
    opts?: { requestId?: string | null },
  ): Promise<void>;
};

function userActor(subject: AuthzSubject) {
  const actor = actorOf(subject.principal);
  if (actor === null || actor.kind !== 'user') {
    throw new AppError('FORBIDDEN', 'Only a user can change secrets.');
  }
  return actor;
}

/**
 * Org secret use cases. Values are sealed with AES-256-GCM and are write-only.
 *
 * @see docs/security/SECURITY_RULES.md#2-product-security-baseline-code-rules
 */
export function createSecretService(
  deps: ServiceDeps & { encryptionKey: Buffer; encryptionKeyVersion: number },
): SecretService {
  const { db } = deps;
  const box = createSecretBox(deps.encryptionKey, deps.encryptionKeyVersion);

  return {
    async list(orgId, subject) {
      assertCan(subject, 'secrets.read_names');
      return await db.forOrg(orgId).secrets.list(ORG_SCOPE);
    },

    async put(orgId, subject, name, value, opts) {
      assertCan(subject, 'secrets.write');
      const actor = userActor(subject);
      const sealed = box.seal(value);
      return await db.withTransaction(async (tx) => {
        const row = await tx.forOrg(orgId).secrets.upsert({
          scopeKey: ORG_SCOPE,
          name,
          ciphertext: new Uint8Array(sealed),
          keyVersion: deps.encryptionKeyVersion,
          createdByUserId: actor.userId,
        });
        await appendAudit(tx, {
          organizationId: orgId,
          actor: auditActor(actor),
          action: 'secret.written',
          target: { kind: 'secret', id: row.id },
          outcome: 'success',
          requestId: opts?.requestId ?? null,
          metadata: { name },
        });
        return { name: row.name, createdAt: row.createdAt, updatedAt: row.updatedAt };
      });
    },

    async delete(orgId, subject, name, opts) {
      assertCan(subject, 'secrets.write');
      const actor = userActor(subject);
      await db.withTransaction(async (tx) => {
        const scoped = tx.forOrg(orgId);
        const existing = await scoped.secrets.get(ORG_SCOPE, name);
        if (existing === null) throw new AppError('NOT_FOUND', 'Secret not found.');
        if (await scoped.secrets.isReferencedByPlan(name, NON_TERMINAL_PLAN_STATUSES)) {
          throw new AppError('CONFLICT', 'The secret is used by a plan that is not finished.');
        }
        await scoped.secrets.delete(ORG_SCOPE, name);
        await appendAudit(tx, {
          organizationId: orgId,
          actor: auditActor(actor),
          action: 'secret.deleted',
          target: { kind: 'secret', id: existing.id },
          outcome: 'success',
          requestId: opts?.requestId ?? null,
          metadata: { name },
        });
      });
    },
  };
}
