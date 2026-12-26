import {
  createAnalysisService,
  createApiKeyService,
  createApprovalService,
  createComponentOverridesService,
  createEnvironmentService,
  createReconcileRequestService,
  createOperationService,
  createPlanService,
  createSpecService,
  createGithubInstallationService,
  createGithubWebhookService,
  createProjectService,
  createRepositoryService,
  createInvitationService,
  createMemberService,
  createAiBudgetService,
  createArchitectService,
  createDiagnosticsService,
  createOrgPolicyService,
  createOrganizationService,
  createSecretService,
  createTargetAvailabilityProbe,
  createTargetService,
  createTransitionService,
  createWebhookSubscriptionService,
  createSessionService,
  createUserService,
} from '@cloudforge/application';
import type { ApiKeyService, SessionService } from '@cloudforge/application';
import { ANALYZER_VERSION } from '@cloudforge/repo-intel';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import type { ApiDeps } from './deps.js';
import { mountRoutes } from './http/route.js';
import type { RouteDef } from './http/route.js';
import { authenticate } from './middleware/authenticate.js';
import { createAuthorizer } from './middleware/authorize.js';
import type { Authorizer } from './middleware/authorize.js';
import { csrf } from './middleware/csrf.js';
import { idempotency } from './middleware/idempotency.js';
import { createRateLimit } from './middleware/rate-limit.js';
import { errorHandler } from './middleware/errors.js';
import { githubWebhookRawBody, jsonParser, requireJsonBody } from './middleware/json.js';
import { requestLogging } from './middleware/logging.js';
import { notFound } from './middleware/not-found.js';
import { resolveOrg } from './middleware/org.js';
import { requestId } from './middleware/request-id.js';
import { httpTelemetry } from './middleware/telemetry.js';
import { analysisRoutes } from './modules/analyses/routes.js';
import { apiKeyRoutes } from './modules/api-keys/routes.js';
import { auditRoutes } from './modules/audit/routes.js';
import { devLoginRoutes } from './modules/auth/dev-login.js';
import { githubRoutes } from './modules/auth/github-routes.js';
import { environmentRoutes } from './modules/environments/routes.js';
import { fixtureRoutes } from './modules/fixtures/routes.js';
import { githubRoutes as githubInstallRoutes } from './modules/github/routes.js';
import { projectRoutes } from './modules/projects/routes.js';
import { repositoryRoutes } from './modules/repositories/routes.js';
import { githubWebhookRoutes } from './modules/github-webhooks/routes.js';
import { invitationRoutes } from './modules/invitations/routes.js';
import { memberRoutes } from './modules/members/routes.js';
import { metaRoutes } from './modules/meta/routes.js';
import { orgRoutes } from './modules/orgs/routes.js';
import { operationRoutes } from './modules/operations/routes.js';
import { approvalRoutes } from './modules/approvals/routes.js';
import { planRoutes } from './modules/plans/routes.js';
import { aiRoutes } from './modules/ai/routes.js';
import { createArchitectAdapter, createDiagnosticsAdapter } from './adapters/ai.js';
import { policyRoutes } from './modules/policy/routes.js';
import { secretRoutes } from './modules/secrets/routes.js';
import { targetRoutes } from './modules/targets/routes.js';
import { sessionRoutes } from './modules/session/routes.js';
import { webhookRoutes } from './modules/webhooks/routes.js';
import { specRoutes } from './modules/specs/routes.js';

const CORS_ALLOWED_HEADERS = [
  'Content-Type',
  'X-CSRF-Token',
  'Idempotency-Key',
  'If-Match',
  'X-Request-Id',
  'X-Correlation-Id',
  'Last-Event-ID',
];
const CORS_EXPOSED_HEADERS = [
  'X-Request-Id',
  'ETag',
  'Location',
  'Idempotent-Replayed',
  'Retry-After',
  'RateLimit-Limit',
  'RateLimit-Remaining',
  'RateLimit-Reset',
  // draft-7 names sent by the rate limiter
  'RateLimit',
  'RateLimit-Policy',
];

/** What the route builder shares with the middleware that runs before it. */
export type RouteParts = {
  sessions: SessionService;
  apiKeys: ApiKeyService;
  authorizer: Authorizer;
};

/** The three services that `authenticate`, `csrf` and the routes share. */
export function createRouteParts(deps: ApiDeps): RouteParts {
  return {
    sessions: createSessionService({ ...deps, sessionSecret: deps.config.secrets.sessionSecret }),
    apiKeys: createApiKeyService({ ...deps, apiKeyPepper: deps.config.secrets.apiKeyPepper }),
    authorizer: createAuthorizer(deps),
  };
}

/**
 * Every `/v1` route definition, in mount order. `buildApp` mounts them and the OpenAPI generator reads them; neither
 * a request nor a handler runs here, so the services only need to exist.
 */
export function buildRouteDefs(deps: ApiDeps, parts: RouteParts): RouteDef<unknown, unknown>[] {
  const { sessions, apiKeys, authorizer } = parts;
  const orgs = createOrganizationService({ ...deps, localDockerEnabled: deps.config.localDocker.enabled });
  const members = createMemberService(deps);
  const invitations = createInvitationService({ ...deps, webOrigin: deps.config.http.webOrigin });
  const policy = createOrgPolicyService({ ...deps, transitions: createTransitionService(deps) });
  const targets = createTargetService({
    ...deps,
    probe: createTargetAvailabilityProbe({
      localDockerEnabled: deps.config.localDocker.enabled,
      aws: deps.config.aws,
    }),
    simulatorFaultsEnabled: deps.config.simulatorFaultsEnabled,
    allowedRegions: deps.config.aws.allowedRegions,
  });
  const secrets = createSecretService({
    ...deps,
    encryptionKey: deps.config.secrets.encryptionKey,
    encryptionKeyVersion: deps.config.secrets.encryptionKeyVersion,
  });

  const webhooks = createWebhookSubscriptionService({
    ...deps,
    encryptionKey: deps.config.secrets.encryptionKey,
    encryptionKeyVersion: deps.config.secrets.encryptionKeyVersion,
    allowLocalhost: deps.config.webhooks.allowLocalhost,
  });

  const githubInstalls = createGithubInstallationService({
    ...deps,
    provider: deps.repoProvider,
    stateSecret: deps.config.secrets.sessionSecret,
    appSlug: deps.config.github.enabled ? deps.config.github.slug : null,
  });
  const repositories = createRepositoryService({
    ...deps,
    provider: deps.repoProvider,
    fixturesEnabled: deps.config.fixtures.enabled,
  });
  const projects = createProjectService(deps);
  const specs = createSpecService({ ...deps, tools: deps.analysisTools });
  const analyses = createAnalysisService({
    ...deps,
    provider: deps.repoProvider,
    tools: deps.analysisTools,
    analyzerVersion: ANALYZER_VERSION,
  });
  const componentOverrides = createComponentOverridesService(deps);
  const environments = createEnvironmentService(deps);
  const plans = createPlanService({ ...deps, provider: deps.repoProvider });
  const approvals = createApprovalService({
    ...deps,
    approvalTtlMinutes: deps.config.lifecycle.approvalTtlMinutes,
  });
  const operations = createOperationService(deps);
  const reconciles = createReconcileRequestService(deps);
  const githubWebhooks = createGithubWebhookService({ ...deps, intents: deps.environmentIntents });
  const aiBudget = createAiBudgetService({
    ...deps,
    ai: {
      provider: deps.config.ai.provider,
      maxDailyCostUsd: deps.config.ai.maxDailyCostUsd,
      priceInputPer1kUsd: deps.config.ai.priceInputPer1kUsd,
      priceOutputPer1kUsd: deps.config.ai.priceOutputPer1kUsd,
    },
  });

  // The port is built from the provider of this app, so a test that replaces `modelProvider` gets the same adapter.
  const architect = createArchitectService({
    ...deps,
    budget: aiBudget,
    port: deps.modelProvider === null ? null : createArchitectAdapter({ provider: deps.modelProvider }),
  });

  const diagnostics = createDiagnosticsService({
    ...deps,
    budget: aiBudget,
    port: deps.modelProvider === null ? null : createDiagnosticsAdapter({ provider: deps.modelProvider }),
  });

  return [
    ...metaRoutes(deps),
    ...devLoginRoutes(deps, sessions),
    ...githubRoutes(deps, sessions, createUserService(deps)),
    ...githubWebhookRoutes(deps, githubWebhooks),
    ...githubInstallRoutes(deps, githubInstalls, authorizer),
    ...fixtureRoutes(repositories, authorizer),
    ...repositoryRoutes(repositories, authorizer),
    ...projectRoutes(projects, authorizer),
    ...specRoutes(specs, authorizer),
    ...analysisRoutes(analyses, componentOverrides, authorizer),
    ...environmentRoutes(environments, deps.environmentIntentService, reconciles, authorizer),
    ...planRoutes(plans, approvals, authorizer),
    ...approvalRoutes(approvals, authorizer),
    ...operationRoutes(
      operations,
      environments,
      { hub: deps.sseHub, db: deps.db, logger: deps.logger },
      authorizer,
    ),
    ...sessionRoutes(deps, sessions),
    ...orgRoutes(orgs),
    ...memberRoutes(members, authorizer),
    ...invitationRoutes(invitations, authorizer),
    ...apiKeyRoutes(apiKeys),
    ...auditRoutes(deps),
    ...policyRoutes(policy, authorizer),
    ...aiRoutes(deps.modelProvider, aiBudget, architect, diagnostics, authorizer),
    ...targetRoutes(targets, authorizer),
    ...secretRoutes(secrets, authorizer),
    ...webhookRoutes(webhooks, authorizer),
  ];
}

/**
 * Builds the Express app. Pure factory used by `main.ts` and tests. Middleware order follows
 * AUTH_AND_TENANCY section 1; `csrf` (CF-018) and `rateLimit` (CF-021) slot in after `authenticate`.
 * `extraRoutes` lets tests mount routes before the not-found and error handlers.
 *
 * @see docs/specs/AUTH_AND_TENANCY.md#1-request-context
 */
export function buildApp(
  deps: ApiDeps,
  opts: { extraRoutes?: RouteDef<unknown, unknown>[] } = {},
): express.Express {
  const app = express();
  app.disable('x-powered-by');

  app.use(requestId(deps.ids));
  app.use(httpTelemetry());
  app.use(requestLogging(deps.logger));
  app.use(helmet());
  app.use(
    cors({
      origin: deps.config.http.webOrigin,
      credentials: true,
      allowedHeaders: CORS_ALLOWED_HEADERS,
      exposedHeaders: CORS_EXPOSED_HEADERS,
    }),
  );
  app.use(requireJsonBody());
  app.use(githubWebhookRawBody());
  app.use(jsonParser());
  const parts = createRouteParts(deps);
  const { sessions, apiKeys, authorizer } = parts;
  app.use(authenticate(sessions, apiKeys, { cookieSecure: deps.config.http.cookieSecure }));
  app.use(csrf(sessions, { webOrigin: deps.config.http.webOrigin }));
  app.use(createRateLimit(deps));

  const router = express.Router();
  router.use('/v1/orgs/:orgId', resolveOrg(deps));
  mountRoutes(
    router,
    [...buildRouteDefs(deps, parts), ...(opts.extraRoutes ?? [])],
    authorizer,
    idempotency(deps),
  );
  app.use(router);

  app.use(notFound());
  app.use(errorHandler(deps.logger));
  return app;
}
