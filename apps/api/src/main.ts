import { ConfigError, loadConfig } from '@cloudforge/config';
import { buildApp } from './app.js';
import { createDeps } from './deps.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

function start(): void {
  let config;
  try {
    config = loadConfig('api');
  } catch (err) {
    // The config error lists variable names only, never values.
    process.stderr.write(`${err instanceof ConfigError ? err.message : 'Invalid API configuration'}\n`);
    process.exit(1);
  }

  const deps = createDeps(config);
  const { logger } = deps;
  const app = buildApp(deps);
  const server = app.listen(config.http.port, (error?: Error) => {
    if (error !== undefined) {
      logger.fatal({ err: error }, 'api failed to start');
      process.exit(1);
    }
    logger.info({ port: config.http.port }, 'api listening');
  });

  let stopping = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'api shutting down');
    const force = setTimeout(() => {
      logger.error({ timeoutMs: SHUTDOWN_TIMEOUT_MS }, 'api shutdown timed out');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    force.unref();
    server.close((closeError) => {
      deps.db
        .close()
        .then(() => {
          clearTimeout(force);
          logger.info({ signal }, 'api shutdown complete');
          process.exitCode = closeError === undefined ? 0 : 1;
        })
        .catch((dbError: unknown) => {
          logger.error({ err: dbError }, 'database close failed');
          process.exitCode = 1;
        });
    });
    server.closeIdleConnections();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

start();
