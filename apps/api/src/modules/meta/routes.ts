import { AppError } from '@cloudforge/core';
import type { AppErrorDetail } from '@cloudforge/core';
import type { TargetKind } from '@cloudforge/contracts';
import pkg from '../../../package.json' with { type: 'json' };
import type { ApiDeps } from '../../deps.js';
import { respond } from '../../http/respond.js';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import { HealthDtoSchema, MetaDtoSchema, ReadinessDtoSchema } from '@cloudforge/contracts';

// Replaced by esbuild `define` in the production bundle (scripts/build.mjs); undefined under tsx.
declare const __CF_BUILD_COMMIT__: string | undefined;
const COMMIT = typeof __CF_BUILD_COMMIT__ === 'string' ? __CF_BUILD_COMMIT__ : 'dev';

const DB_TIMEOUT_MS = 2000;

async function checkDb(deps: ApiDeps): Promise<'ok' | 'down'> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'down'>((resolve) => {
    timer = setTimeout(() => {
      resolve('down');
    }, DB_TIMEOUT_MS);
  });
  try {
    const query = deps.db.raw.query('SELECT 1', []).then(() => 'ok' as const);
    return await Promise.race([query, timeout]);
  } catch (err) {
    deps.logger.warn({ err, check: 'db' }, 'readiness check failed');
    return 'down';
  } finally {
    clearTimeout(timer);
  }
}

// shortcut: `aws` is not listed until the aws target exists; the API spec does not say how to derive it.
function targetKinds(deps: ApiDeps): TargetKind[] {
  return deps.config.localDocker.enabled ? ['simulated', 'local_docker'] : ['simulated'];
}

/**
 * `/healthz` (liveness), `/readyz` (DB and queue) and `/v1/meta`.
 *
 * @see docs/specs/API.md#4-health-and-metadata
 */
export function metaRoutes(deps: ApiDeps): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'get',
      path: '/healthz',
      operationId: 'getHealth',
      summary: 'Get health',
      responses: { 200: HealthDtoSchema },
      permission: 'public',
      handler: (_req, res) => {
        respond(res, 200, { status: 'ok' });
        return Promise.resolve();
      },
    }),
    route({
      method: 'get',
      path: '/readyz',
      operationId: 'getReadiness',
      summary: 'Get readiness',
      responses: { 200: ReadinessDtoSchema },
      permission: 'public',
      handler: async (_req, res) => {
        const checks = { db: await checkDb(deps), queue: await deps.readiness.queue() };
        const failing = Object.entries(checks).filter(([, status]) => status === 'down');
        if (failing.length > 0) {
          const details: AppErrorDetail[] = failing.map(([name]) => ({
            code: 'check_failed',
            message: `The ${name} check failed.`,
            meta: { check: name },
          }));
          throw new AppError('SERVICE_UNAVAILABLE', 'A dependency is unavailable.', { details });
        }
        respond(res, 200, { status: 'ready', checks });
      },
    }),
    route({
      method: 'get',
      path: '/v1/meta',
      operationId: 'getMeta',
      summary: 'Get meta',
      responses: { 200: MetaDtoSchema },
      permission: 'public',
      handler: (_req, res) => {
        respond(res, 200, {
          version: pkg.version,
          commit: COMMIT,
          features: {
            aiProvider: deps.config.ai.provider,
            githubApp: deps.config.github.enabled,
            fixtures: deps.config.fixtures.enabled,
            devLogin: deps.config.auth.devLoginEnabled,
            targetKinds: targetKinds(deps),
          },
        });
        return Promise.resolve();
      },
    }),
  ];
}
