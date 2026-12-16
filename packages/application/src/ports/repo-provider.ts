import type { RepositoryRow } from '@cloudforge/db';

export type RefInfo = {
  type: 'branch' | 'pull_request';
  name: string;
  commitSha: string;
  pullRequestNumber: number | null;
  title: string | null;
};

export type CandidateRepo = {
  providerRepoId: string;
  fullName: string;
  private: boolean;
  defaultBranch: string;
};

export type Page = { cursor?: string; limit: number };

/**
 * What the use cases need from a source provider. `application` may not import `repo-intel`, so
 * the API adapter implements this structurally. Adapters throw `AppError` (`NOT_FOUND`,
 * `GITHUB_UNAVAILABLE`, `GITHUB_RATE_LIMITED`, `REPO_TOO_LARGE`) and never include tokens in them.
 *
 * @see docs/architecture/MODULES.md#52-dependency-injection
 */
export type RepoProviderPort = {
  resolveRef(
    repo: RepositoryRow,
    ref: { type: 'branch' | 'pull_request' | 'commit'; name: string },
  ): Promise<{ commitSha: string }>;
  listRefs(
    repo: RepositoryRow,
    type: 'branch' | 'pull_request',
    page: Page,
  ): Promise<{ items: RefInfo[]; nextCursor: string | null }>;
  listFixtures(): Promise<{ name: string; tooLarge: boolean }[]>;
  /** `null` when GitHub is disabled. */
  github: {
    getInstallation(installationId: number): Promise<{
      accountLogin: string;
      accountType: 'User' | 'Organization';
      repositorySelection: 'all' | 'selected';
      permissions: Record<string, string>;
      suspendedAt: Date | null;
    }>;
    listInstallationRepositories(
      installationId: number,
      page: Page,
    ): Promise<{ items: CandidateRepo[]; nextCursor: string | null }>;
    /** The repository as the installation sees it; `NOT_FOUND` when it cannot see it. */
    getRepository(installationId: number, providerRepoId: string): Promise<CandidateRepo>;
  } | null;
};
