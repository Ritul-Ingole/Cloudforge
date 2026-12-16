import { z } from 'zod';
import { IsoDateTimeSchema } from '../common.js';

/** Secret name pattern; the database enforces the same pattern (`secrets_name_check`). */
export const SecretNameSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{1,62}$/, 'must match ^[a-z][a-z0-9-]{1,62}$');

/** A secret as the API shows it. The value is write-only and never part of any response. */
export const SecretDtoSchema = z.strictObject({
  name: z.string(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type SecretDto = z.infer<typeof SecretDtoSchema>;

export const PutSecretRequestSchema = z.strictObject({ value: z.string().min(1).max(4096) });
export type PutSecretRequest = z.infer<typeof PutSecretRequestSchema>;
