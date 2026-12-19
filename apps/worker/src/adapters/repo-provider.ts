import path from 'node:path';
import type { GitHubClient, RepoSource } from '@cloudforge/repo-intel';
import { createFixtureSource, createGithubSource } from '@cloudforge/repo-intel';
import type { Db, RepositoryRow } from '@cloudforge/db';

const FIXTURE_NAME = /^[a-z0-9-]{1,64}$/;
const FIXTURE_PREFIX = 'fixture:';

/** The repository cannot be read on this worker (GitHub is disabled or the installation is gone). Not retryable. */
export class RepoSourceUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RepoSourceUnavailableError';
  }
}

/** Gives the `RepoSource` for a repository row. */
export type RepoSourceFactory = (repo: RepositoryRow) => Promise<RepoSource>;

/**
 * Worker-side repository access: fixtures through the fixture source, GitHub through the GitHub App
 * client. Both implement `RepoSource` (REPO_INTELLIGENCE section 3). `github` is null when GitHub is
 * disabled in the worker config.
 *
 * @see docs/architecture/MODULES.md#52-dependency-injection
 */
export function createRepoSourceFactory(opts: {
  db: Db;
  fixturesDir: string;
  github: GitHubClient | null;
  /** Parent of the temporary directories GitHub archives are extracted into. */
  workDir: string;
}): RepoSourceFactory {
  return async (repo) => {
    if (repo.provider === 'local_fixture') {
      const name = repo.providerRepoId.startsWith(FIXTURE_PREFIX)
        ? repo.providerRepoId.slice(FIXTURE_PREFIX.length)
        : '';
      if (!FIXTURE_NAME.test(name)) throw new RepoSourceUnavailableError('Unknown fixture repository.');
      return createFixtureSource(opts.fixturesDir, name);
    }
    if (opts.github === null)
      throw new RepoSourceUnavailableError('GitHub is not configured for the worker.');
    const installation =
      repo.githubInstallationId === null
        ? null
        : await opts.db.forOrg(repo.organizationId).githubInstallations.get(repo.githubInstallationId);
    if (installation === null)
      throw new RepoSourceUnavailableError('The GitHub installation is not available.');
    return createGithubSource(
      opts.github,
      Number(installation.installationId),
      repo.fullName,
      path.join(opts.workDir, 'github'),
    );
  };
}
