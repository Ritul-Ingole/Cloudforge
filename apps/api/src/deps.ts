import type { ServiceDeps } from '@cloudforge/application';
import type { ApiConfig } from '@cloudforge/config';
import { createLogger, newId, systemClock } from '@cloudforge/core';
import { createDb } from '@cloudforge/db';
import pkg from '../package.json' with { type: 'json' };

/** Composition root output for the API: service ports plus config and readiness probes. */
export type ApiDeps = ServiceDeps & {
  config: Readonly<ApiConfig>;
  readiness: { queue(): Promise<'ok' | 'skipped' | 'down'> };
};

/**
 * Builds the real dependencies from validated config. The queue probe reports `skipped` until the
 * `QueuePing` port arrives (CF-043/CF-044).
 *
 * @see docs/architecture/MODULES.md#52-dependency-injection
 */
export function createDeps(config: Readonly<ApiConfig>): ApiDeps {
  return {
    db: createDb({ url: config.database.url, poolSize: config.database.poolSize }),
    clock: systemClock,
    logger: createLogger({
      service: 'api',
      level: config.logLevel,
      version: pkg.version,
      env: config.nodeEnv,
    }),
    ids: { newId },
    config,
    readiness: { queue: () => Promise.resolve('skipped') },
  };
}
