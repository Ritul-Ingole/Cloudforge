import type { Logger } from '@cloudforge/core';
import type { TxDb } from '@cloudforge/db';

/**
 * Intents an inbound event may raise against an environment. The real implementation arrives with
 * CF-053 (deletion intents); until then {@link noopEnvironmentIntents} only records that the intent
 * was deferred.
 *
 * @see docs/specs/STATE_MACHINES.md#6-intent-processing
 */
export type EnvironmentIntents = {
  requestDelete(
    input: {
      organizationId: string;
      environmentId: string;
      reason: 'pr_closed';
      actor: { type: 'github'; id: null };
    },
    tx: TxDb,
  ): Promise<void>;
};

/** Logs the fixed text and the ids (no payload data) and changes nothing. */
export function noopEnvironmentIntents(logger: Logger): EnvironmentIntents {
  return {
    requestDelete(input) {
      logger.info(
        { organizationId: input.organizationId, environmentId: input.environmentId, reason: input.reason },
        'intent deferred: requires CF-053',
      );
      return Promise.resolve();
    },
  };
}
