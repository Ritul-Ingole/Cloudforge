import { ConfigError, loadConfig } from '@cloudforge/config';
import { startTelemetry } from '@cloudforge/observability';
import pkg from '../package.json' with { type: 'json' };
import { buildApp } from './app.js';
import { createDeps } from './deps.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

async function start(): Promise<void> {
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
  // Telemetry starts before the app is built and before the first request. Without an endpoint it does nothing.
  const telemetry = await startTelemetry({
    serviceName: 'api',
    version: pkg.version,
    endpoint: config.otel.endpoint,
    logger,
    resourceServiceName: config.otel.serviceName,
    environment: config.nodeEnv,
  });
  const app = buildApp(deps);
  try {
    await deps.sseHub.start();
  } catch (err) {
    logger.fatal({ err }, 'api failed to start the event stream listener');
    process.exit(1);
  }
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
    // Open event streams never end by themselves: stop the hub first, or `server.close` would wait for them.
    deps.sseHub
      .stop()
      .catch((hubError: unknown) => {
        logger.error({ err: hubError }, 'event stream hub stop failed');
      })
      .finally(() => {
        server.close((closeError) => {
          deps.db
            .close()
            .then(() => telemetry.shutdown())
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
      });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

start().catch((err: unknown) => {
  process.stderr.write(`api failed to start: ${err instanceof Error ? err.message : 'unknown error'}\n`);
  process.exit(1);
});
