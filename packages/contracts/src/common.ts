import { z } from 'zod';

/** UUID string (all IDs are UUIDv7). */
export const UuidSchema = z.uuid();

/** ISO-8601 UTC timestamp ending in `Z`, e.g. `2027-01-05T10:22:31.123Z`. */
export const IsoDateTimeSchema = z.iso.datetime({ offset: false });

/** Money as a decimal string: digits, optional fraction of 1-6 digits, no sign, no exponent. */
export const DecimalStringSchema = z.string().regex(/^\d+(\.\d{1,6})?$/, 'must be a decimal string');

/** DNS label used for environment and spec names: `^[a-z][a-z0-9-]{0,30}[a-z0-9]$`. */
export const DnsLabelSchema = z.string().regex(/^[a-z][a-z0-9-]{0,30}[a-z0-9]$/, 'must be a DNS label');

/** Validation or compile issue returned to clients. */
export const IssueSchema = z.strictObject({
  path: z.string().optional(),
  code: z.string().min(1),
  message: z.string(),
  severity: z.enum(['error', 'warning']),
  meta: z.record(z.string(), z.unknown()).optional(),
});
export type Issue = z.infer<typeof IssueSchema>;

/** Who did something: a user, an API key or the system. */
export const PrincipalRefSchema = z.strictObject({
  kind: z.enum(['user', 'api_key', 'system']),
  id: UuidSchema.nullable(),
  displayName: z.string(),
});
export type PrincipalRef = z.infer<typeof PrincipalRefSchema>;

/** A reachable URL of a deployed component. */
export const EndpointSchema = z.strictObject({
  component: z.string().min(1),
  url: z.string().min(1),
  protocol: z.literal('http'),
});
export type Endpoint = z.infer<typeof EndpointSchema>;
