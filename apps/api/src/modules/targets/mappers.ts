import type { TargetView } from '@cloudforge/application';
import type { TargetDto } from '@cloudforge/contracts';

export function toTargetDto({ row, config, availability }: TargetView): TargetDto {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    enabled: row.enabled,
    liveEnabled: row.liveEnabled,
    config,
    configVersion: row.configVersion,
    availability,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
