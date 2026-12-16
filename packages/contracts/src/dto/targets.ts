import { z } from 'zod';
import { DnsLabelSchema, IsoDateTimeSchema, UuidSchema } from '../common.js';
import { TARGET_KINDS } from '../enums.js';
import { TargetConfigSchema } from '../target-config.js';

export const TargetAvailabilitySchema = z.strictObject({
  status: z.enum(['available', 'unavailable', 'unknown']),
  reason: z.string().nullable(),
});
export type TargetAvailability = z.infer<typeof TargetAvailabilitySchema>;

export const TargetDtoSchema = z.strictObject({
  id: UuidSchema,
  name: z.string(),
  kind: z.enum(TARGET_KINDS),
  enabled: z.boolean(),
  liveEnabled: z.boolean(),
  config: TargetConfigSchema,
  configVersion: z.number().int().min(1),
  availability: TargetAvailabilitySchema,
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type TargetDto = z.infer<typeof TargetDtoSchema>;

export const CreateTargetRequestSchema = z
  .strictObject({ name: DnsLabelSchema, kind: z.enum(TARGET_KINDS), config: TargetConfigSchema })
  .refine((body) => body.config.kind === body.kind, {
    path: ['config', 'kind'],
    error: 'must equal kind',
  });
export type CreateTargetRequest = z.infer<typeof CreateTargetRequestSchema>;

/** `kind` is not accepted: it cannot change after creation. */
export const UpdateTargetRequestSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    config: TargetConfigSchema.optional(),
    liveEnabled: z.boolean().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, { error: 'at least one field is required' });
export type UpdateTargetRequest = z.infer<typeof UpdateTargetRequestSchema>;
