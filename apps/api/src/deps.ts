import { createModelProvider, loadMockResponses } from '@cloudforge/ai';
import type { ModelProvider } from '@cloudforge/ai';
import { createEnvironmentIntentService } from '@cloudforge/application';
import type {
  AnalysisToolsPort,
  EnvironmentIntents,
  EnvironmentIntentService,
  RepoProviderPort,
  ServiceDeps,
} from '@cloudforge/application';
import type { ApiConfig } from '@cloudforge/config';
import { AppError, createLogger, newId, systemClock } from '@cloudforge/core';
import { createTelemetry, traceLogMixin } from '@cloudforge/observability';
import { createDb } from '@cloudforge/db';
import { createSqsQueue } from '@cloudforge/queue';
import { createSseHub } from './sse/hub.js';
import type { SseHub } from './sse/hub.js';
import { GithubError, createGithubClient } from '@cloudforge/repo-intel';
import type { GitHubClient } from '@cloudforge/repo-intel';
import path from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import { instrumentProvider } from './adapters/ai.js';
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
  /** The narrow port the PR-close webhook uses. */
  environmentIntents: EnvironmentIntents;
  /** The full intent service behind the delete, force-destroy and extend routes (CF-053). */
  environmentIntentService: EnvironmentIntentService;
  /** Fans domain events out to open event streams. `main.ts` starts and stops it. */
  sseHub: SseHub;
  /** Fixture and GitHub repository access (CF-031). */
  repoProvider: RepoProviderPort;
  /** Overrides and draft specs from analyses (CF-042). */
  analysisTools: AnalysisToolsPort;
  /** The AI model provider; null when `AI_PROVIDER=disabled` (CF-068). */
  modelProvider: ModelProvider | null;
};

/**
 * Readiness probe for the operations queue. The QueuePort stays inside this closure and is never
 * given to services. Any failure maps to `down`; the probe never throws.
 */
function queueReadiness(queue: ApiConfig['queue']): ApiDeps['readiness']['queue'] {
  // ApiConfig has no dlqUrl yet. The API only calls ping(), which never reads the DLQ URL; add
  // `dlqUrl` to ApiConfig before the API needs dlqDepth().
  const port = createSqsQueue({
    ...(queue.endpoint ? { endpoint: queue.endpoint } : {}),
    region: queue.region,
    queueUrl: queue.operationsUrl,
    dlqUrl: queue.operationsUrl,
  });
  return () =>
    port.ping().then(
      () => 'ok' as const,
      () => 'down' as const,
    );
}

/**
 * Builds the real dependencies from validated config.
 *
 * @see docs/architecture/MODULES.md#52-dependency-injection
 */
export function createDeps(config: Readonly<ApiConfig>): ApiDeps {
  const logger = createLogger({
    service: 'api',
    level: config.logLevel,
    version: pkg.version,
    env: config.nodeEnv,
    mixin: traceLogMixin,
  });
  const telemetry = createTelemetry();
  const db = createDb({ url: config.database.url, poolSize: config.database.poolSize, telemetry });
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
  const modelProvider = createModelProvider(
    {
      provider: config.ai.provider,
      liveCallsEnabled: config.ai.liveCallsEnabled,
      bedrock: config.ai.bedrock,
    },
    // Canned mock responses are read when `evals/*.mock-responses.json` exists; absent files mean rules only.
    { clock: systemClock, mockResponses: loadMockResponses(path.resolve('evals')) },
  );
  const intents = createEnvironmentIntentService({
    db,
    clock: systemClock,
    logger,
    ids: { newId },
    telemetry,
  });
  return {
    db,
    clock: systemClock,
    logger,
    ids: { newId },
    telemetry,
    config,
    readiness: { queue: queueReadiness(config.queue) },
    githubOAuth: config.github.enabled ? createGithubSignIn(config.github, githubClient ?? undefined) : null,
    environmentIntents: intents,
    environmentIntentService: intents,
    sseHub: createSseHub({
      db,
      databaseUrl: config.database.url,
      logger,
      maxConnections: config.http.sseMaxConnections,
      telemetry,
    }),
    analysisTools: createAnalysisTools(),
    modelProvider: modelProvider === null ? null : instrumentProvider(modelProvider, telemetry),
    repoProvider: createRepoProvider({
      db,
      fixturesDir: path.resolve(config.fixtures.dir),
      fixturesEnabled: config.fixtures.enabled,
      github: githubClient,
    }),
  };
}
