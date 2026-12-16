import type { GithubWebhookService } from '@cloudforge/application';
import type { ApiDeps } from '../../deps.js';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import { githubWebhookHandler } from './handlers.js';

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
      permission: 'public',
      handler: (req, res) => handle(req, res),
    }),
  ];
}
