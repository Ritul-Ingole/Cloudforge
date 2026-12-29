import { randomBytes } from 'node:crypto';
import { homedir, hostname } from 'node:os';
import path from 'node:path';
import {
  createAnalysisRunService,
  createEnvironmentIntentService,
  createSecretMaterializer,
  createTransitionService,
} from '@cloudforge/application';
import type {
  AnalysisRunService,
  EnvironmentIntentService,
  SecretMaterializer,
  TransitionService,
} from '@cloudforge/application';
import type { WorkerConfig } from '@cloudforge/config';
import type { TargetKind } from '@cloudforge/contracts';
import { createLogger, newId, systemClock } from '@cloudforge/core';
import type { Clock, Logger, Telemetry } from '@cloudforge/core';
import { createTelemetry, traceLogMixin } from '@cloudforge/observability';
import { createDb, createSecretBox } from '@cloudforge/db';
import { checkLocalDockerAvailability, createProvisionerRegistry } from '@cloudforge/provisioner';
import type { LocalDockerSettings, ProvisionerAdapter } from '@cloudforge/provisioner';
import { createGithubClient } from '@cloudforge/repo-intel';
import type { Db, TxDb } from '@cloudforge/db';
import { createSqsQueue } from '@cloudforge/queue';
import type { QueuePort } from '@cloudforge/queue';
import pkg from '../package.json' with { type: 'json' };
import localImages from '../../../infra/local/images.json' with { type: 'json' };
import { withAwsGuardAudit } from './adapters/aws-guard-audit.js';
import { createRepoSourceFactory } from './adapters/repo-provider.js';
import type { RepoSourceFactory } from './adapters/repo-provider.js';

/** The Postgres base image every local Postgres build starts from (digest pinned in infra/local/images.json). */
export const POSTGRES_BASE_IMAGE: string = localImages.postgres;

/**
 * PATH for the Docker and Terraform children. The worker cannot read `process.env`, so this is a fixed list of the
 * usual install locations. Set TERRAFORM_BIN to an absolute path when Terraform is elsewhere.
 */
export const LOCAL_CHILD_PATH = '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin';

/** How often the worker re-checks local_docker and logs the result (Docker or Terraform can come and go). */
export const LOCAL_DOCKER_CHECK_MS = 300_000;

/**
 * Application services handlers may call: the transition service, the analysis-run service (CF-048), the
 * secret materializer and a transaction runner (CF-052). The others arrive with the tasks that need them.
 */
export type ApplicationServices = {
  transitions: TransitionService;
  analyses: AnalysisRunService;
  secrets: SecretMaterializer;
  /** Deletion intents; the `ttl-expiry` job raises them (CF-053). */
  environmentIntents: EnvironmentIntentService;
  /** Runs `fn` in one database transaction (the apply handler's `verify_approval` step needs one). */
  withTransaction<T>(fn: (tx: TxDb) => Promise<T>): Promise<T>;
};

/** Timers of the consumer. Tests pass small values; nothing else reads the wall clock. */
export type WorkerTiming = {
  /** Heartbeat interval. */
  heartbeatMs: number;
  /** Pause after a receive that returned nothing, so an empty queue never spins. */
  idleDelayMs: number;
  /** Long-poll wait passed to `receive`. */
  receiveWaitSeconds: number;
  /** How long a forced stop waits for handlers to settle after their signal was aborted. */
  forcedSettleMs: number;
  /** Pause between attempts to become scheduler leader. */
  electionRetryMs: number;
};

export const DEFAULT_TIMING: WorkerTiming = {
  heartbeatMs: 20_000,
  idleDelayMs: 500,
  receiveWaitSeconds: 20,
  forcedSettleMs: 5000,
  electionRetryMs: 15_000,
};

export type WorkerDeps = {
  db: Db;
  /** Connection URL for the dedicated leader-election connection (never logged). */
  databaseUrl: string;
  clock: Clock;
  logger: Logger;
  ids: { newId(): string };
  workerId: string;
  queue: QueuePort;
  services: ApplicationServices;
  /** Repository access for handlers (fixtures and GitHub). */
  sources: RepoSourceFactory;
  /** One provisioner adapter per target kind. */
  adapters: Record<TargetKind, ProvisionerAdapter>;
  /** `CF_DATA_DIR`: simulator state, sources and work directories live below it. */
  dataDir: string;
  /** `PLAN_EXECUTION_TTL_HOURS`: how long an accepted execution plan can be approved. */
  planExecutionTtlHours: number;
  concurrency: number;
  timing: WorkerTiming;
  /** Spans and metric samples (OBSERVABILITY sections 2 and 3). A no-op until the SDK starts. */
  telemetry: Telemetry;
  /** Random source for backoff jitter; tests pass a fixed one. */
  random: () => number;
};

/** `${hostname}:${pid}:${random6}` as in QUEUE_AND_WORKER section 1. */
export function newWorkerId(): string {
  return `${hostname()}:${String(process.pid)}:${randomBytes(3).toString('hex')}`;
}

/** Builds the real dependencies from validated worker config. */
export function createDeps(config: Readonly<WorkerConfig>): WorkerDeps {
  const logger = createLogger({
    service: 'worker',
    level: config.logLevel,
    version: pkg.version,
    env: config.nodeEnv,
    mixin: traceLogMixin,
  });
  const telemetry = createTelemetry();
  const db = createDb({ url: config.database.url, poolSize: config.database.poolSize, telemetry });
  const ids = { newId };
  const localSettings: LocalDockerSettings = {
    enabled: config.localDocker.enabled,
    terraformBin: config.terraformBin,
    dockerHost: config.localDocker.dockerHost,
    home: homedir(),
    path: LOCAL_CHILD_PATH,
    dataDir: path.resolve(config.dataDir),
    modulesDir: path.resolve('infra/modules/local-docker'),
    providerLockFile: path.resolve('infra/provider-locks/local-docker/.terraform.lock.hcl'),
    postgresBaseImage: POSTGRES_BASE_IMAGE,
    logger,
    telemetry,
  };
  if (localSettings.enabled) watchLocalDocker(localSettings, logger);
  const github = config.github.enabled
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
    databaseUrl: config.database.url,
    clock: systemClock,
    logger,
    ids,
    workerId: newWorkerId(),
    queue: createSqsQueue({
      ...(config.queue.endpoint ? { endpoint: config.queue.endpoint } : {}),
      region: config.queue.region,
      queueUrl: config.queue.operationsUrl,
      dlqUrl: config.queue.dlqUrl,
    }),
    services: {
      transitions: createTransitionService({ db, clock: systemClock, logger, ids, telemetry }),
      environmentIntents: createEnvironmentIntentService({ db, clock: systemClock, logger, ids }),
      analyses: createAnalysisRunService({ db, clock: systemClock }),
      secrets: createSecretMaterializer({
        db,
        box: createSecretBox(config.secrets.encryptionKey, config.secrets.encryptionKeyVersion),
        keyVersion: config.secrets.encryptionKeyVersion,
      }),
      withTransaction: (fn) => db.withTransaction(fn),
    },
    sources: createRepoSourceFactory({
      db,
      fixturesDir: path.resolve(config.fixtures.dir),
      github,
      workDir: path.resolve(config.dataDir, 'work'),
    }),
    adapters: adaptersOf(config, db, localSettings),
    dataDir: path.resolve(config.dataDir),
    planExecutionTtlHours: config.lifecycle.planExecutionTtlHours,
    concurrency: config.worker.concurrency,
    timing: DEFAULT_TIMING,
    telemetry,
    random: Math.random,
  };
}

/**
 * The provisioner adapters. The aws adapter is always built with its settings: its live guard (CF_AWS_LIVE_ENABLED
 * and the allowlists) decides whether it may act. The audit wrapper records refusals.
 */
function adaptersOf(
  config: Readonly<WorkerConfig>,
  db: Db,
  localSettings: LocalDockerSettings,
): Record<TargetKind, ProvisionerAdapter> {
  const registry = createProvisionerRegistry({
    localDocker: localSettings,
    aws: {
      live: {
        enabled: config.awsLiveEnabled,
        allowedAccounts: config.aws.allowedAccountIds,
        allowedRegions: config.aws.allowedRegions,
      },
      terraformBin: config.terraformBin,
      dataDir: path.resolve(config.dataDir),
      modulesDir: path.resolve('infra/modules/aws'),
      providerLockFile: path.resolve('infra/provider-locks/aws/.terraform.lock.hcl'),
      postgresBaseImage: POSTGRES_BASE_IMAGE,
    },
  });
  return { ...registry, aws: withAwsGuardAudit(registry.aws, db) };
}

/**
 * Logs whether local_docker can run, at start and every five minutes. The check is informational: a prepare or
 * apply repeats it and fails with TARGET_UNAVAILABLE and the same reason. The timer is unref'd, so it never keeps
 * the process alive.
 */
function watchLocalDocker(settings: LocalDockerSettings, logger: Logger): void {
  const check = async (): Promise<void> => {
    const result = await checkLocalDockerAvailability(settings);
    if (result.status === 'available') logger.info({}, 'local_docker is available');
    else logger.warn({ reason: result.reason }, 'local_docker is unavailable');
  };
  void check().catch(() => undefined);
  const timer = setInterval(() => {
    void check().catch(() => undefined);
  }, LOCAL_DOCKER_CHECK_MS);
  timer.unref();
}
