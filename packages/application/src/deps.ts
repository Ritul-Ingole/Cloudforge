import type { Clock, Logger, Telemetry } from '@cloudforge/core';
import type { Db } from '@cloudforge/db';

/** Ports every application service receives. Tests pass fakes. */
export type ServiceDeps = {
  db: Db;
  clock: Clock;
  logger: Logger;
  ids: { newId(): string };
  /** Spans and metric samples. Optional: without it nothing is recorded. */
  telemetry?: Telemetry;
};

/** Who performs an action. */
export type Actor =
  { kind: 'user'; userId: string } | { kind: 'api_key'; apiKeyId: string } | { kind: 'system'; name: string };
