import { newId, sanitizeText } from '@cloudforge/core';
import type { Prisma } from '../generated/prisma/client.js';
import { clientOf } from '../tx.js';
import type { TxDb } from '../tx.js';
import type { Db } from '../db.js';

// Keys that may hold secrets are dropped, not masked (task CF-014 section 6 step 5).
const SECRET_KEY = /secret|token|password|value/i;
const MAX_DEPTH = 8;

/**
 * Makes metadata safe to store: string values go through `sanitizeText`, keys that look like
 * secrets are dropped at every depth, and values JSON cannot hold are converted or removed.
 */
export function sanitizeAuditMetadata(input: unknown, depth = 0): Prisma.InputJsonValue | null | undefined {
  if (depth > MAX_DEPTH) return '[truncated]';
  if (input === null) return null;
  if (typeof input === 'string') return sanitizeText(input);
  if (typeof input === 'number') return Number.isFinite(input) ? input : null;
  if (typeof input === 'boolean') return input;
  if (typeof input === 'bigint') return input.toString();
  if (input instanceof Date) return input.toISOString();
  if (Array.isArray(input)) {
    return input.map((item: unknown) => sanitizeAuditMetadata(item, depth + 1) ?? null);
  }
  if (typeof input === 'object') {
    const out: Record<string, Prisma.InputJsonValue | null> = {};
    for (const [key, value] of Object.entries(input)) {
      if (SECRET_KEY.test(key)) continue;
      const clean = sanitizeAuditMetadata(value, depth + 1);
      if (clean !== undefined) out[key] = clean;
    }
    return out;
  }
  return undefined;
}

/**
 * Appends one audit row, in the caller's transaction when given a `TxDb`. Metadata is sanitized.
 * Audit rows are append-only: the database rejects updates.
 *
 * @see docs/security/SECURITY_RULES.md#2-product-security-baseline-code-rules
 */
export async function appendAudit(
  tx: TxDb | Db,
  a: {
    organizationId: string | null;
    actor: { type: 'user' | 'api_key' | 'system' | 'github'; id: string | null };
    action: string;
    target?: { kind: string; id: string } | null;
    outcome: 'success' | 'denied' | 'failure';
    requestId?: string | null;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  const metadata = sanitizeAuditMetadata(a.metadata ?? {});
  await clientOf(tx).auditEvent.create({
    data: {
      id: newId(),
      organizationId: a.organizationId,
      actorType: a.actor.type,
      actorId: a.actor.id,
      action: a.action,
      targetKind: a.target?.kind ?? null,
      targetId: a.target?.id ?? null,
      outcome: a.outcome,
      requestId: a.requestId ?? null,
      metadata: metadata as Prisma.InputJsonObject,
    },
  });
}
