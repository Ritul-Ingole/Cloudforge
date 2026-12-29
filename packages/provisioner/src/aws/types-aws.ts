import type { TargetConfig } from '@cloudforge/contracts';

/** The aws variant of the target configuration (the contracts package exports the union only). */
export type AwsTargetConfig = Extract<TargetConfig, { kind: 'aws' }>;
