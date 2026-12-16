import { randomInt, timingSafeEqual } from 'node:crypto';
import { API_KEY_SCOPES } from '@cloudforge/contracts';
import type { ApiKeyScope } from '@cloudforge/contracts';
import { AppError, hmacSha256Hex, randomToken } from '@cloudforge/core';
import { appendAudit } from '@cloudforge/db';
import type { ApiKeyRow } from '@cloudforge/db';
import type { Actor, ServiceDeps } from '../deps.js';
import { auditActor } from './audit-actor.js';

const KEY_PATTERN = /^cfk_([0-9A-HJKMNP-TV-Z]{12})_([A-Za-z0-9_-]{43})$/;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const DAY_MS = 86_400_000;
/** `lastUsedAt` is written at most once per this interval per key. */
const TOUCH_INTERVAL_MS = 60_000;
// Compared against when the key ID is unknown, so unknown and wrong-secret keys cost the same.
const UNKNOWN_KEY_HASH = '0'.repeat(64);

export type ApiKeyService = {
  /** The full key (`cfk_<keyId>_<secret>`) is returned here once. Only its HMAC is stored. */
  create(
    orgId: string,
    actor: Actor,
    input: { name: string; scopes: ApiKeyScope[]; expiresInDays?: number | undefined },
    opts?: { requestId?: string | null },
  ): Promise<{ apiKey: ApiKeyRow; secret: string }>;
  list(orgId: string): Promise<ApiKeyRow[]>;
  /** 404 if missing, idempotent if already revoked. `keyId` is the key's `id`. */
  revoke(orgId: string, actor: Actor, keyId: string, opts?: { requestId?: string | null }): Promise<void>;
  authenticate(
    bearer: string,
  ): Promise<
    | { ok: true; apiKeyId: string; organizationId: string; scopes: ApiKeyScope[] }
    | { ok: false; code: 'UNAUTHENTICATED' | 'API_KEY_REVOKED' }
  >;
};

/** Splits a full key into its public key ID and secret, or returns null when the format is wrong. */
export function parseApiKey(raw: string): { keyId: string; secret: string } | null {
  const match = KEY_PATTERN.exec(raw);
  const keyId = match?.[1];
  const secret = match?.[2];
  return keyId === undefined || secret === undefined ? null : { keyId, secret };
}

function newKeyId(): string {
  let id = '';
  for (let i = 0; i < 12; i += 1) id += CROCKFORD.charAt(randomInt(CROCKFORD.length));
  return id;
}

function isScope(value: string): value is ApiKeyScope {
  return (API_KEY_SCOPES as readonly string[]).includes(value);
}

/**
 * API key use cases. The pepper-keyed HMAC of the secret is the only thing stored.
 *
 * @see docs/specs/AUTH_AND_TENANCY.md#5-api-keys
 */
export function createApiKeyService(deps: ServiceDeps & { apiKeyPepper: Buffer }): ApiKeyService {
  const { db, clock } = deps;
  const hashSecret = (secret: string): string => hmacSha256Hex(deps.apiKeyPepper, secret);

  return {
    async create(orgId, actor, input, opts) {
      if (actor.kind !== 'user') throw new AppError('FORBIDDEN', 'Only a user can create an API key.');
      const days = input.expiresInDays;
      if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 365)) {
        throw new AppError('VALIDATION_FAILED', 'The request is invalid.', {
          details: [{ path: '/expiresInDays', code: 'out_of_range', message: 'Must be between 1 and 365.' }],
        });
      }
      const keyId = newKeyId();
      const secret = randomToken(32);
      const expiresAt = days === undefined ? undefined : new Date(clock.now().getTime() + days * DAY_MS);
      const apiKey = await db.withTransaction(async (tx) => {
        const created = await tx.forOrg(orgId).apiKeys.create({
          name: input.name,
          keyId,
          secretHash: hashSecret(secret),
          scopes: input.scopes,
          createdByUserId: actor.userId,
          ...(expiresAt === undefined ? {} : { expiresAt }),
        });
        await appendAudit(tx, {
          organizationId: orgId,
          actor: auditActor(actor),
          action: 'api_key.created',
          target: { kind: 'api_key', id: created.id },
          outcome: 'success',
          requestId: opts?.requestId ?? null,
          metadata: { name: input.name, scopes: input.scopes },
        });
        return created;
      });
      return { apiKey, secret: `cfk_${keyId}_${secret}` };
    },

    list(orgId) {
      return db.forOrg(orgId).apiKeys.list();
    },

    async revoke(orgId, actor, keyId, opts) {
      await db.withTransaction(async (tx) => {
        const scoped = tx.forOrg(orgId);
        const key = await scoped.apiKeys.get(keyId);
        if (key === null) throw new AppError('NOT_FOUND', 'API key not found.');
        if (key.revokedAt !== null) return;
        if (!(await scoped.apiKeys.revoke(keyId, clock.now()))) return;
        await appendAudit(tx, {
          organizationId: orgId,
          actor: auditActor(actor),
          action: 'api_key.revoked',
          target: { kind: 'api_key', id: keyId },
          outcome: 'success',
          requestId: opts?.requestId ?? null,
        });
      });
    },

    async authenticate(bearer) {
      const parsed = parseApiKey(bearer);
      if (parsed === null) return { ok: false, code: 'UNAUTHENTICATED' };
      const found = await db.global.apiKeysLookup.findByKeyId(parsed.keyId);
      // The HMAC is computed whether or not the key exists, and both digests are 32 bytes.
      const presented = Buffer.from(hashSecret(parsed.secret), 'hex');
      const stored = Buffer.from(found?.secretHash ?? UNKNOWN_KEY_HASH, 'hex');
      const matches = stored.length === presented.length && timingSafeEqual(stored, presented);
      if (found === null || !matches) return { ok: false, code: 'UNAUTHENTICATED' };
      const now = clock.now();
      if (found.revokedAt !== null || (found.expiresAt !== null && found.expiresAt <= now)) {
        return { ok: false, code: 'API_KEY_REVOKED' };
      }
      await db
        .forOrg(found.organizationId)
        .apiKeys.touchLastUsedIfStale(found.id, now, new Date(now.getTime() - TOUCH_INTERVAL_MS));
      return {
        ok: true,
        apiKeyId: found.id,
        organizationId: found.organizationId,
        scopes: found.scopes.filter(isScope),
      };
    },
  };
}
