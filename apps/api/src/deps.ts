import { noopEnvironmentIntents } from '@cloudforge/application';
import type {
  AnalysisToolsPort,
  EnvironmentIntents,
  RepoProviderPort,
  ServiceDeps,
} from '@cloudforge/application';
import type { ApiConfig } from '@cloudforge/config';
import { AppError, createLogger, newId, systemClock } from '@cloudforge/core';
import { createDb } from '@cloudforge/db';
import { GithubError, createGithubClient } from '@cloudforge/repo-intel';
import type { GitHubClient } from '@cloudforge/repo-intel';
import path from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import { createAnalysisTools } from './adapters/analysis-tools.js';
import { createRepoProvider } from './adapters/repo-provider.js';
import { createGithubOAuth } from './modules/auth/github-oauth.js';
import type { GithubOAuthPort } from './modules/auth/github-oauth.js';

type EnabledGithub = Extract<ApiConfig['github'], { enabled: true }>;

/**
 * Sign-in port backed by the GitHub App client. Client errors become AppError with fixed messages
 * and no cause, so a token or response body can never reach a log line or a response.
 */
export function createGithubSignIn(github: EnabledGithub, client?: GitHubClient): GithubOAuthPort {
  const oauth = createGithubOAuth({ clientId: github.clientId, clientSecret: github.clientSecret });
  const appClient =
    client ??
    createGithubClient({
      appId: github.appId,
      slug: github.slug,
      clientId: github.clientId,
      clientSecret: github.clientSecret,
      privateKeyPem: github.privateKeyPem,
    });
  return {
    authorizeUrl: (params) => oauth.authorizeUrl(params),
    async exchangeUserCode(code) {
      try {
        return await appClient.exchangeUserCode(code);
      } catch (err) {
        if (err instanceof GithubError && err.code === 'GITHUB_RATE_LIMITED') {
          throw new AppError('GITHUB_RATE_LIMITED', 'GitHub rate limit reached.');
        }
        throw new AppError('GITHUB_UNAVAILABLE', 'GitHub is unavailable.');
      }
    },
  };
}

/** Composition root output for the API: service ports plus config and readiness probes. */
export type ApiDeps = ServiceDeps & {
  config: Readonly<ApiConfig>;
  readiness: { queue(): Promise<'ok' | 'skipped' | 'down'> };
  /** GitHub sign-in port; null when `GITHUB_APP_ENABLED=false`. */
  githubOAuth: GithubOAuthPort | null;
  /** Deletion intents raised by webhooks. A recorded no-op until CF-053. */
  environmentIntents: EnvironmentIntents;
  /** Fixture and GitHub repository access (CF-031). */
  repoProvider: RepoProviderPort;
  /** Overrides and draft specs from analyses (CF-042). */
  analysisTools: AnalysisToolsPort;
};

/**
 * Builds the real dependencies from validated config. The queue probe reports `skipped` until the
 * `QueuePing` port arrives (CF-043/CF-044).
 *
 * @see docs/architecture/MODULES.md#52-dependency-injection
 */
export function createDeps(config: Readonly<ApiConfig>): ApiDeps {
  const logger = createLogger({
    service: 'api',
    level: config.logLevel,
    version: pkg.version,
    env: config.nodeEnv,
  });
  const db = createDb({ url: config.database.url, poolSize: config.database.poolSize });
  // One GitHub client serves sign-in and repository access; it is null when GitHub is disabled.
  const githubClient = config.github.enabled
    ? createGithubClient({
        appId: config.github.appId,
        slug: config.github.slug,
        clientId: config.github.clientId,
        clientSecret: config.github.clientSecret,
        privateKeyPem: config.github.privateKeyPem,
      })
    : null;
  return {
    db,
    clock: systemClock,
    logger,
    ids: { newId },
    config,
    readiness: { queue: () => Promise.resolve('skipped') },
    githubOAuth: config.github.enabled ? createGithubSignIn(config.github, githubClient ?? undefined) : null,
    environmentIntents: noopEnvironmentIntents(logger),
    analysisTools: createAnalysisTools(),
    repoProvider: createRepoProvider({
      db,
      fixturesDir: path.resolve(config.fixtures.dir),
      fixturesEnabled: config.fixtures.enabled,
      github: githubClient,
    }),
  };
}
