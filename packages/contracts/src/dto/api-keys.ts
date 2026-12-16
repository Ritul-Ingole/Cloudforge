import { z } from 'zod';
import { IsoDateTimeSchema, UuidSchema } from '../common.js';
import { API_KEY_SCOPES } from '../enums.js';

const ScopeSchema = z.enum(API_KEY_SCOPES);

/** An API key as listed. It never contains the secret; `keyPrefix` is `cfk_` plus the key ID. */
export const ApiKeyDtoSchema = z.strictObject({
  id: UuidSchema,
  name: z.string(),
  keyPrefix: z.string(),
  scopes: z.array(ScopeSchema),
  createdAt: IsoDateTimeSchema,
  lastUsedAt: IsoDateTimeSchema.nullable(),
  expiresAt: IsoDateTimeSchema.nullable(),
  revokedAt: IsoDateTimeSchema.nullable(),
});
export type ApiKeyDto = z.infer<typeof ApiKeyDtoSchema>;

/** The only response that carries the full key, shown once. */
export const CreateApiKeyResponseSchema = z.strictObject({ apiKey: ApiKeyDtoSchema, secret: z.string() });
export type CreateApiKeyResponse = z.infer<typeof CreateApiKeyResponseSchema>;

export const CreateApiKeyRequestSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  scopes: z
    .array(ScopeSchema)
    .min(1)
    .refine((scopes) => new Set(scopes).size === scopes.length, 'scopes must not repeat'),
  expiresInDays: z.number().int().min(1).max(365).optional(),
});
export type CreateApiKeyRequest = z.infer<typeof CreateApiKeyRequestSchema>;
