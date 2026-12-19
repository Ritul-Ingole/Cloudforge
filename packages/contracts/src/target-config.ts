import { z } from 'zod';

const SIMULATOR_FAULT_POINTS = ['build', 'plan', 'apply', 'health', 'destroy', 'observe'] as const;
/**
 * `unexpected_resource` is only meaningful at the `plan` point: the plan then holds one resource the IR does
 * not know, so conformance fails (TERRAFORM_EXECUTION section 8, CF-050).
 */
const SIMULATOR_FAULT_MODES = [
  'fail',
  'lock_held',
  'partial',
  'unknown',
  'hang',
  'unexpected_resource',
] as const;

/** One scripted failure of the simulated target. */
export const SimulatorFaultSchema = z.strictObject({
  point: z.enum(SIMULATOR_FAULT_POINTS),
  mode: z.enum(SIMULATOR_FAULT_MODES),
  code: z.string().min(1).max(60).optional(),
  component: z.string().min(1).max(60).optional(),
  times: z.number().int().min(1).max(1000),
});
export type SimulatorFault = z.infer<typeof SimulatorFaultSchema>;

const delay = z.number().int().min(0).max(60_000);

export const SimulatedTargetConfigSchema = z.strictObject({
  kind: z.literal('simulated'),
  delays: z
    .strictObject({
      buildMs: delay.default(200),
      planMs: delay.default(100),
      applyMsPerResource: delay.default(100),
      healthMs: delay.default(100),
    })
    .default({ buildMs: 200, planMs: 100, applyMsPerResource: 100, healthMs: 100 }),
  // Non-empty only when the deployment sets SIMULATOR_FAULTS_ENABLED=true; the service checks that.
  faults: z.array(SimulatorFaultSchema).max(50).default([]),
});

export const LocalDockerTargetConfigSchema = z.strictObject({
  kind: z.literal('local_docker'),
  maxConcurrentApplies: z.number().int().min(1).max(4).default(2),
});

const arn = z.string().regex(/^arn:aws:[a-z0-9-]+:[a-z0-9-]*:\d{0,12}:.{1,200}$/, 'must be an AWS ARN');
const awsName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, 'invalid name');
const cidr = z
  .string()
  .regex(/^(?:\d{1,3}\.){3}\d{1,3}\/(?:\d|[12]\d|3[0-2])$/, 'must be an IPv4 CIDR')
  .refine(
    (value) =>
      (value.split('/')[0] ?? '').split('.').every((octet) => Number(octet) >= 0 && Number(octet) <= 255),
    'must be an IPv4 CIDR',
  );

export const AwsTargetConfigSchema = z
  .strictObject({
    kind: z.literal('aws'),
    accountId: z.string().regex(/^\d{12}$/, 'must be a 12-digit account ID'),
    region: z.literal('ap-south-1'),
    allowedRegions: z.array(z.string().regex(/^[a-z]{2}-[a-z]+-\d$/)).min(1),
    provisionerRoleArn: arn,
    executionRoleArn: arn,
    codebuildProjectName: awsName,
    clusterArn: arn,
    vpcId: z.string().regex(/^vpc-[0-9a-f]{8,17}$/, 'must be a VPC ID'),
    subnetIds: z.array(z.string().regex(/^subnet-[0-9a-f]{8,17}$/, 'must be a subnet ID')).length(2),
    ecrRepositoryUri: z.string().min(1).max(300),
    stateBucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, 'must be an S3 bucket name'),
    artifactsBucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, 'must be an S3 bucket name'),
    ssmPrefix: z.literal('/cloudforge'),
    ingressCidrs: z.array(cidr).max(20),
    allowPublicInternet: z.boolean().default(false),
    logRetentionDays: z.union([z.literal(1), z.literal(3), z.literal(5), z.literal(7)]).default(3),
    maxConcurrentApplies: z.literal(1).default(1),
  })
  .refine((c) => c.allowPublicInternet || !c.ingressCidrs.includes('0.0.0.0/0'), {
    path: ['ingressCidrs'],
    error: '0.0.0.0/0 requires allowPublicInternet to be true',
  });

/**
 * Configuration of a deployment target, discriminated by `kind`. Stored in
 * `deployment_targets.config`. The Docker host is never part of it.
 *
 * @see docs/specs/TERRAFORM_EXECUTION.md#3-target-configuration
 */
export const TargetConfigSchema = z.discriminatedUnion('kind', [
  SimulatedTargetConfigSchema,
  LocalDockerTargetConfigSchema,
  AwsTargetConfigSchema,
]);
export type TargetConfig = z.infer<typeof TargetConfigSchema>;
