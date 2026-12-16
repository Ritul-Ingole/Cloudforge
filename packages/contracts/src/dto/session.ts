import { z } from 'zod';
import { IsoDateTimeSchema, UuidSchema } from '../common.js';
import { ROLES, TARGET_KINDS } from '../enums.js';
import { UserDtoSchema } from './orgs.js';

/**
 * The signed-in user, their CSRF token and their memberships.
 *
 * @see docs/specs/API.md#5-session-and-identity
 */
export const SessionDtoSchema = z.strictObject({
  user: UserDtoSchema,
  csrfToken: z.string(),
  expiresAt: IsoDateTimeSchema,
  memberships: z.array(
    z.strictObject({
      organization: z.strictObject({ id: UuidSchema, slug: z.string(), name: z.string() }),
      role: z.enum(ROLES),
    }),
  ),
});
export type SessionDto = z.infer<typeof SessionDtoSchema>;

/**
 * Public deployment facts: version and which features are on.
 *
 * @see docs/specs/API.md#4-health-and-metadata
 */
export const MetaDtoSchema = z.strictObject({
  version: z.string(),
  commit: z.string(),
  features: z.strictObject({
    aiProvider: z.enum(['disabled', 'mock', 'bedrock']),
    githubApp: z.boolean(),
    fixtures: z.boolean(),
    devLogin: z.boolean(),
    targetKinds: z.array(z.enum(TARGET_KINDS)),
  }),
});
export type MetaDto = z.infer<typeof MetaDtoSchema>;
