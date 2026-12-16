import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { RepoProviderPort } from '@cloudforge/application';
import { AppError, isAppError } from '@cloudforge/core';
import type { Db, RepositoryRow } from '@cloudforge/db';
import { GithubError, SourceError, createFixtureSource } from '@cloudforge/repo-intel';
import type { GitHubClient } from '@cloudforge/repo-intel';

const FIXTURE_NAME = /^[a-z0-9-]{1,64}$/;
const FIXTURE_PREFIX = 'fixture:';

/** Turns provider failures into catalog errors with fixed messages (no tokens, no response bodies). */
function mapError(err: unknown): AppError {
  if (isAppError(err)) return err;
  if (err instanceof GithubError) {
    if (err.code === 'NOT_FOUND') return new AppError('NOT_FOUND', 'Repository not found.');
    if (err.code === 'GITHUB_RATE_LIMITED')
      return new AppError('GITHUB_RATE_LIMITED', 'GitHub rate limit reached.');
    return new AppError('GITHUB_UNAVAILABLE', 'GitHub is unavailable.');
  }
  if (err instanceof SourceError) {
    if (err.code === 'SOURCE_NOT_FOUND') return new AppError('NOT_FOUND', 'Repository not found.');
    if (err.code === 'REPO_TOO_LARGE') return new AppError('REPO_TOO_LARGE', 'The repository is too large.');
  }
  return new AppError('GITHUB_UNAVAILABLE', 'The repository source is unavailable.');
}

async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw mapError(err);
  }
}

/**
 * Implements `RepoProviderPort` with `@cloudforge/repo-intel`: fixtures through the local fixture
 * source, GitHub through the GitHub App client. `github` is null when GitHub is disabled.
 *
 * @see docs/architecture/MODULES.md#52-dependency-injection
 */
export function createRepoProvider(opts: {
  db: Db;
  fixturesDir: string;
  fixturesEnabled: boolean;
  github: GitHubClient | null;
}): RepoProviderPort {
  const { db, github } = opts;

  function fixtureSource(repo: RepositoryRow) {
    const name = repo.providerRepoId.startsWith(FIXTURE_PREFIX)
      ? repo.providerRepoId.slice(FIXTURE_PREFIX.length)
      : '';
    if (!FIXTURE_NAME.test(name)) throw new AppError('NOT_FOUND', 'Repository not found.');
    return createFixtureSource(opts.fixturesDir, name);
  }

  async function installationNumber(repo: RepositoryRow): Promise<number> {
    const installation =
      repo.githubInstallationId === null
        ? null
        : await db.forOrg(repo.organizationId).githubInstallations.get(repo.githubInstallationId);
    if (installation === null)
      throw new AppError('GITHUB_UNAVAILABLE', 'The GitHub installation is not available.');
    return Number(installation.installationId);
  }

  return {
    resolveRef: (repo, ref) =>
      guarded(async () =>
        repo.provider === 'local_fixture'
          ? fixtureSource(repo).resolve(ref)
          : (github ?? failDisabled()).resolveRef(await installationNumber(repo), repo.fullName, ref),
      ),

    listRefs: (repo, type, page) =>
      guarded(async () => {
        if (repo.provider === 'local_fixture') {
          if (type !== 'branch') return { items: [], nextCursor: null };
          const { commitSha } = await fixtureSource(repo).resolve({ type: 'branch', name: 'main' });
          return {
            items: [
              { type: 'branch' as const, name: 'main', commitSha, pullRequestNumber: null, title: null },
            ],
            nextCursor: null,
          };
        }
        return (github ?? failDisabled()).listRefs(await installationNumber(repo), repo.fullName, type, page);
      }),

    async listFixtures() {
      if (!opts.fixturesEnabled) return [];
      let entries: string[];
      try {
        entries = await readdir(opts.fixturesDir);
      } catch {
        return [];
      }
      const found: { name: string; tooLarge: boolean }[] = [];
      for (const name of entries.filter((n) => FIXTURE_NAME.test(n)).sort()) {
        const stat = await lstat(path.join(opts.fixturesDir, name)).catch(() => null);
        if (stat === null || !stat.isDirectory()) continue;
        try {
          await createFixtureSource(opts.fixturesDir, name).resolve({ type: 'branch', name: 'main' });
          found.push({ name, tooLarge: false });
        } catch (err) {
          if (err instanceof SourceError && err.code === 'REPO_TOO_LARGE')
            found.push({ name, tooLarge: true });
        }
      }
      return found;
    },

    github:
      github === null
        ? null
        : {
            getInstallation: (installationId) =>
              guarded(async () => {
                const i = await github.getInstallation(installationId);
                return {
                  accountLogin: i.accountLogin,
                  accountType: i.accountType === 'User' ? ('User' as const) : ('Organization' as const),
                  repositorySelection: i.repositorySelection,
                  permissions: i.permissions,
                  suspendedAt: i.suspendedAt === null ? null : new Date(i.suspendedAt),
                };
              }),
            listInstallationRepositories: (installationId, page) =>
              guarded(async () => {
                const result = await github.listInstallationRepositories(installationId, page);
                return {
                  items: result.items.map((r) => ({
                    providerRepoId: r.providerRepoId,
                    fullName: r.fullName,
                    private: r.private,
                    defaultBranch: r.defaultBranch,
                  })),
                  nextCursor: result.nextCursor,
                };
              }),
            getRepository: (installationId, providerRepoId) =>
              guarded(async () => {
                const r = await github.getRepository(installationId, providerRepoId);
                return {
                  providerRepoId: r.providerRepoId,
                  fullName: r.fullName,
                  private: r.private,
                  defaultBranch: r.defaultBranch,
                };
              }),
          },
  };
}

function failDisabled(): never {
  throw new AppError('GITHUB_NOT_CONFIGURED', 'GitHub is not configured.');
}
