import type { OrgPolicyDto } from '@cloudforge/contracts';
import { OrgPolicySettingsSchema } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { OrgPolicyRow } from '@cloudforge/db';

export function toOrgPolicyDto(row: OrgPolicyRow): OrgPolicyDto {
  return {
    version: row.version,
    settings: OrgPolicySettingsSchema.parse(row.settings),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** `"<version>"`, the ETag value of a versioned resource. */
export function etagOf(version: number): string {
  return `"${String(version)}"`;
}

/**
 * Reads `If-Match` as `"<version>"`. Missing is `400 VALIDATION_FAILED` with `if_match_required`;
 * anything else that is not a quoted integer is `if_match_invalid`.
 *
 * @see docs/specs/API.md#13-optimistic-concurrency
 */
export function parseIfMatch(header: string | undefined): number {
  const fail = (code: string, message: string) =>
    new AppError('VALIDATION_FAILED', 'The request is invalid.', {
      details: [{ path: '/headers/if-match', code, message }],
    });
  if (header === undefined) throw fail('if_match_required', 'The If-Match header is required.');
  const match = /^"(\d{1,9})"$/.exec(header.trim());
  if (match?.[1] === undefined) throw fail('if_match_invalid', 'If-Match must be a quoted version number.');
  return Number(match[1]);
}
