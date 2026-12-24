import type { GithubWebhookService } from '@cloudforge/application';
import type { ApiDeps } from '../../deps.js';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import { githubWebhookHandler } from './handlers.js';
import { GithubWebhookAcceptedSchema, GithubWebhookSeenSchema } from '@cloudforge/contracts';

/**
 * `POST /v1/webhooks/github`: public (GitHub authenticates with the HMAC signature, not a session),
 * rate limited by the `webhook` class. The body is the raw bytes captured by `githubWebhookRawBody`.
 *
 * @see docs/specs/API.md#7-repositories-projects-analyses-and-specs
 */
export function githubWebhookRoutes(
  deps: ApiDeps,
  service: GithubWebhookService,
): RouteDef<unknown, unknown>[] {
  const handle = githubWebhookHandler(deps, service);
  return [
    route({
      method: 'post',
      path: '/v1/webhooks/github',
      operationId: 'receiveGithubWebhook',
      summary: 'Receive github webhook',
      responses: { 202: GithubWebhookAcceptedSchema, 200: GithubWebhookSeenSchema },
      errors: [401, 413],
      permission: 'public',
      handler: (req, res) => handle(req, res),
    }),
  ];
}
