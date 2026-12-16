import { API_KEY_SCOPES } from '@cloudforge/contracts';
import type { ApiKeyDto, ApiKeyScope } from '@cloudforge/contracts';
import type { ApiKeyRow } from '@cloudforge/db';

function isScope(value: string): value is ApiKeyScope {
  return (API_KEY_SCOPES as readonly string[]).includes(value);
}

/** Maps a key to its DTO. The secret hash and the key ID's secret part are never copied. */
export function toApiKeyDto(key: ApiKeyRow): ApiKeyDto {
  return {
    id: key.id,
    name: key.name,
    keyPrefix: `cfk_${key.keyId}`,
    scopes: key.scopes.filter(isScope),
    createdAt: key.createdAt.toISOString(),
    lastUsedAt: key.lastUsedAt?.toISOString() ?? null,
    expiresAt: key.expiresAt?.toISOString() ?? null,
    revokedAt: key.revokedAt?.toISOString() ?? null,
  };
}
