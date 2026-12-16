import type { TargetConfig, TargetKind } from '@cloudforge/contracts';

export type TargetAvailabilityProbe = {
  check(target: { kind: TargetKind; config: TargetConfig; liveEnabled: boolean }): Promise<{
    status: 'available' | 'unavailable' | 'unknown';
    reason: string | null;
  }>;
};

/**
 * The API-side probe. It reads configuration only and never calls Docker, Terraform or AWS: the
 * worker checks the real thing at execution time.
 *
 * @see docs/specs/TERRAFORM_EXECUTION.md#3-target-configuration
 */
export function createTargetAvailabilityProbe(opts: {
  localDockerEnabled: boolean;
  aws: { allowedAccountIds: readonly string[]; allowedRegions: readonly string[] };
}): TargetAvailabilityProbe {
  return {
    check(target) {
      const { config } = target;
      switch (config.kind) {
        case 'simulated':
          return Promise.resolve({ status: 'available', reason: null });
        case 'local_docker':
          return Promise.resolve(
            opts.localDockerEnabled
              ? { status: 'unknown', reason: 'checked by worker at execution' }
              : { status: 'unavailable', reason: 'local Docker disabled in this deployment' },
          );
        case 'aws': {
          const live =
            target.liveEnabled &&
            opts.aws.allowedAccountIds.includes(config.accountId) &&
            opts.aws.allowedRegions.includes(config.region);
          return Promise.resolve(
            live
              ? { status: 'unknown', reason: 'verified by worker live guard' }
              : { status: 'unavailable', reason: 'live AWS not enabled' },
          );
        }
      }
    },
  };
}
