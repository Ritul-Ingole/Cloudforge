import type { GithubInstallationDto } from '@cloudforge/contracts';
import type { GithubInstallationRow } from '@cloudforge/db';

export function toGithubInstallationDto(row: GithubInstallationRow): GithubInstallationDto {
  return {
    id: row.id,
    installationId: Number(row.installationId),
    accountLogin: row.accountLogin,
    accountType: row.accountType,
    repositorySelection: row.repositorySelection === 'selected' ? 'selected' : 'all',
    suspendedAt: row.suspendedAt === null ? null : row.suspendedAt.toISOString(),
  };
}
