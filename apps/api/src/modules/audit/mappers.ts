import type { AuditEventDto } from '@cloudforge/contracts';
import type { AuditEventRow } from '@cloudforge/db';

function metadataOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Maps an audit row to `AuditEventDto`. `actorName` is the display name looked up for the actor. */
export function toAuditEventDto(row: AuditEventRow, actorName: string): AuditEventDto {
  return {
    id: row.id,
    actor: {
      kind: row.actorType === 'github' ? 'system' : row.actorType,
      id: row.actorId,
      displayName: actorName,
    },
    action: row.action,
    target:
      row.targetKind !== null && row.targetId !== null ? { kind: row.targetKind, id: row.targetId } : null,
    outcome: row.outcome,
    requestId: row.requestId,
    metadata: metadataOf(row.metadata),
    occurredAt: row.occurredAt.toISOString(),
  };
}
