import type { TxDb } from '@cloudforge/db';

/**
 * Intents an inbound event may raise against an environment. The implementation is
 * `createEnvironmentIntentService` (CF-053). The PR-close webhook uses only this narrow port.
 *
 * @see docs/specs/STATE_MACHINES.md#6-intent-processing
 */
export type EnvironmentIntents = {
  requestDelete(
    input: {
      organizationId: string;
      environmentId: string;
      reason: 'pr_closed';
      actor: { type: 'system'; id: string };
    },
    tx: TxDb,
  ): Promise<unknown>;
};
