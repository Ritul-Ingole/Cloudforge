import { z } from 'zod';
import { IsoDateTimeSchema, PrincipalRefSchema, UuidSchema } from '../common.js';
import { PageQuerySchema } from '../pagination.js';

/**
 * One audit event as returned by `GET /audit-events`.
 *
 * @see docs/specs/API.md#6-organizations-and-administration
 */
export const AuditEventDtoSchema = z.strictObject({
  id: UuidSchema,
  actor: PrincipalRefSchema,
  action: z.string(),
  target: z.strictObject({ kind: z.string(), id: UuidSchema }).nullable(),
  outcome: z.enum(['success', 'denied', 'failure']),
  requestId: UuidSchema.nullable(),
  metadata: z.record(z.string(), z.unknown()),
  occurredAt: IsoDateTimeSchema,
});
export type AuditEventDto = z.infer<typeof AuditEventDtoSchema>;

/** Query of `GET /audit-events`. The only sort is newest first, so `sort` may only be `-occurredAt`. */
export const AuditEventsQuerySchema = PageQuerySchema.extend({
  cursor: z.string().min(1).max(512).optional(),
  action: z.string().min(1).max(80).optional(),
  actorId: UuidSchema.optional(),
  from: IsoDateTimeSchema.optional(),
  to: IsoDateTimeSchema.optional(),
  sort: z.literal('-occurredAt').optional(),
});
export type AuditEventsQuery = z.infer<typeof AuditEventsQuerySchema>;
