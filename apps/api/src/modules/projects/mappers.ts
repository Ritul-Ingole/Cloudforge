import type { ProjectDto } from '@cloudforge/contracts';
import { ANALYSIS_STATUSES } from '@cloudforge/contracts';
import type { ProjectWithAnalysis } from '@cloudforge/db';

export function toProjectDto(row: ProjectWithAnalysis): ProjectDto {
  const a = row.latestAnalysis;
  const status = ANALYSIS_STATUSES.find((s) => s === a?.status);
  return {
    id: row.id,
    repositoryId: row.repositoryId,
    name: row.name,
    slug: row.slug,
    rootPath: row.rootPath,
    createdAt: row.createdAt.toISOString(),
    archivedAt: row.archivedAt === null ? null : row.archivedAt.toISOString(),
    latestAnalysis:
      a === null || status === undefined
        ? null
        : { id: a.id, status, completedAt: a.completedAt === null ? null : a.completedAt.toISOString() },
  };
}
