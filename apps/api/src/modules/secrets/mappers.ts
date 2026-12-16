import type { SecretMeta } from '@cloudforge/application';
import type { SecretDto } from '@cloudforge/contracts';

/** Name and timestamps only. There is no field that could carry a value. */
export function toSecretDto(secret: SecretMeta): SecretDto {
  return {
    name: secret.name,
    createdAt: secret.createdAt.toISOString(),
    updatedAt: secret.updatedAt.toISOString(),
  };
}
