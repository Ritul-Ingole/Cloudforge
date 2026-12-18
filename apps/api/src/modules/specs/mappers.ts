import type { SpecRevisionView } from '@cloudforge/application';
import type { SpecDto, SpecRevisionDto } from '@cloudforge/contracts';
import type { SpecRow } from '@cloudforge/db';

export function toSpecDto(row: SpecRow): SpecDto {
  return {
    id: row.id,
    projectId: row.projectId,
    name: row.name,
    latestRevision: row.latestRevision,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    archivedAt: row.archivedAt === null ? null : row.archivedAt.toISOString(),
  };
}

export function toSpecRevisionDto(view: SpecRevisionView): SpecRevisionDto {
  const { row } = view;
  return {
    id: row.id,
    specId: row.specId,
    revision: row.revision,
    source: row.source,
    contentYaml: row.contentYaml,
    specDigest: row.specDigest,
    warnings: view.warnings,
    createdBy: view.createdBy,
    createdAt: row.createdAt.toISOString(),
  };
}
