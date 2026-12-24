import { ConfigError, loadConfig } from '@cloudforge/config';
import { createSecretBox } from '@cloudforge/db';
import { createConsumer } from './consumer/loop.js';
import { createDeps } from './deps.js';
import { createDispatcher } from './dispatcher/leader.js';
import type { Dispatcher } from './dispatcher/leader.js';
import { createRegistry } from './handlers/registry.js';
import { createRelay } from './relay/relay.js';
import { SCHEDULED_JOBS } from './scheduler/registry.js';
import { createScheduler } from './scheduler/runner.js';

function start(): void {
  let config;
  try {
    config = loadConfig('worker');
  } catch (err) {
    // The config error lists variable names only, never values.
    process.stderr.write(`${err instanceof ConfigError ? err.message : 'Invalid worker configuration'}\n`);
    process.exit(1);
  }

  const deps = createDeps(config);
  const { logger } = deps;
  logger.info({ workerId: deps.workerId, roles: config.worker.roles }, 'worker starting');

  let consumer: ReturnType<typeof createConsumer> | undefined;
  let relay: ReturnType<typeof createRelay> | undefined;
  let scheduler: ReturnType<typeof createScheduler> | undefined;
  let dispatcher: Dispatcher | undefined;
  for (const role of config.worker.roles) {
    if (role === 'consumer') {
      consumer = createConsumer(deps, createRegistry(config.nodeEnv));
      consumer.start();
    } else if (role === 'relay') {
      relay = createRelay({ db: deps.db, queue: deps.queue, clock: deps.clock, logger });
      relay.start();
    } else if (role === 'scheduler') {
      scheduler = createScheduler(deps, SCHEDULED_JOBS);
      scheduler.start().catch(() => {
        logger.error('scheduler failed to start');
      });
    } else {
      const box = createSecretBox(config.secrets.encryptionKey, config.secrets.encryptionKeyVersion);
      dispatcher = createDispatcher({
        db: deps.db,
        databaseUrl: deps.databaseUrl,
        clock: deps.clock,
        logger,
        workerId: deps.workerId,
        random: deps.random,
        open: (sealed) => box.open(sealed),
        allowLocalhost: config.webhooks.allowLocalhost,
      });
      dispatcher.start().catch(() => {
        logger.error('dispatcher failed to start');
      });
    }
  }

  let stopping = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'worker shutting down');
    void (async () => {
      await scheduler?.stop(); // leader first, so a standby can take over
      await dispatcher?.stop(); // same for the dispatcher: leadership goes before the loops wind down
      await relay?.stop(); // before the consumer: no new messages while handlers wind down
      const result = (await consumer?.stop({ graceSeconds: config.worker.shutdownGraceSeconds })) ?? 'clean';
      await deps.db.close();
      logger.info({ signal, result }, 'worker shutdown complete');
      process.exit(result === 'clean' ? 0 : 1);
    })().catch((err: unknown) => {
      logger.error({ err }, 'worker shutdown failed');
      process.exit(1);
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

start();
