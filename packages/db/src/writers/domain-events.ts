import { EVENT_DATA_SCHEMAS } from '@cloudforge/contracts';
import type { EventType } from '@cloudforge/contracts';
import { AppError, newId } from '@cloudforge/core';
import { clientOf } from '../tx.js';
import type { TxDb } from '../tx.js';

/**
 * Records a domain event inside the caller's transaction. `data` must match the schema of `type`;
 * a mismatch is a programming error and throws `INTERNAL`, which rolls the transaction back.
 *
 * @see docs/specs/EVENTS.md#4-emission-rules
 */
export async function recordDomainEvent(
  tx: TxDb,
  e: {
    organizationId: string;
    type: EventType;
    subject: { kind: string; id: string };
    environmentId?: string | null;
    correlationId?: string | null;
    causationId?: string | null;
    data: unknown;
  },
): Promise<{ id: string; seq: bigint }> {
  if (!Object.hasOwn(EVENT_DATA_SCHEMAS, e.type)) {
    throw new AppError('INTERNAL', `Unknown domain event type "${e.type}"`);
  }
  const parsed = EVENT_DATA_SCHEMAS[e.type].safeParse(e.data);
  if (!parsed.success) {
    throw new AppError('INTERNAL', `Data for domain event "${e.type}" is invalid`, {
      details: parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join('/'),
        code: 'event_data_invalid',
        message: issue.code,
      })),
    });
  }
  return clientOf(tx).domainEvent.create({
    data: {
      id: newId(),
      organizationId: e.organizationId,
      type: e.type,
      subjectKind: e.subject.kind,
      subjectId: e.subject.id,
      environmentId: e.environmentId ?? null,
      correlationId: e.correlationId ?? null,
      causationId: e.causationId ?? null,
      data: parsed.data,
    },
    select: { id: true, seq: true },
  });
}
