import { FIXTURE_CONNECTION_LABEL, GITHUB_CONNECTION_LABEL } from '@cloudforge/contracts';
import type { RefDto, RepositoryDto } from '@cloudforge/contracts';
import type { RepositoryRow } from '@cloudforge/db';
import type { RefInfo } from '@cloudforge/application';

export function toRepositoryDto(row: RepositoryRow): RepositoryDto {
  return {
    id: row.id,
    provider: row.provider,
    fullName: row.fullName,
    defaultBranch: row.defaultBranch,
    isPrivate: row.isPrivate,
    trustedForBuild: row.trustedForBuild,
    connectionLabel: row.provider === 'local_fixture' ? FIXTURE_CONNECTION_LABEL : GITHUB_CONNECTION_LABEL,
    createdAt: row.createdAt.toISOString(),
    disconnectedAt: row.disconnectedAt === null ? null : row.disconnectedAt.toISOString(),
  };
}

export function toRefDto(ref: RefInfo): RefDto {
  return {
    type: ref.type,
    name: ref.name,
    commitSha: ref.commitSha,
    pullRequestNumber: ref.pullRequestNumber,
    title: ref.title,
  };
}
