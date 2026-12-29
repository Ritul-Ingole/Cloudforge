import type { Candidate } from '@cloudforge/compiler';
import type { TargetConfig } from '@cloudforge/contracts';

type AwsTargetConfig = Extract<TargetConfig, { kind: 'aws' }>;
import { compareCodePoints } from '../sort.js';
import { escapeTerraformString } from '../terraform/escape.js';
import { assertEcrDigestRef } from './images.js';
import { ssmParameterName } from './ssm-names.js';

/**
 * Builds the Terraform JSON configuration for an aws environment (TERRAFORM_EXECUTION section 5,
 * MODULE_CATALOG section 2.3). Every value is checked against the module variable rules before the files
 * are returned. Secret values never reach this function: it receives SSM parameter ARNs only.
 *
 * Provider and backend: the S3 backend uses a lock file (`use_lockfile`), the provider pins the account
 * (`allowed_account_ids`) and sets the ownership labels as default tags, so every tag-capable resource
 * carries `cloudforge.managed = "true"` at creation (CF-083).
 *
 * @see docs/specs/TERRAFORM_EXECUTION.md#5-generated-configuration
 * @see docs/specs/MODULE_CATALOG.md#23-aws-infraaws-provider-hashicorpaws--60
 */

export class AwsGenerateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AwsGenerateError';
  }
}

export const AWS_PROVIDER_CONSTRAINT = '~> 6.75';
export const AWS_REGION = 'ap-south-1';
export const AWS_REQUIRED_TERRAFORM = '~> 1.16.0';
/** The only resource types an aws environment may create (MODULE_CATALOG section 3). */
export const AWS_RESOURCE_TYPES: readonly string[] = [
  'aws_security_group',
  'aws_vpc_security_group_ingress_rule',
  'aws_vpc_security_group_egress_rule',
  'aws_cloudwatch_log_group',
  'aws_ecs_task_definition',
  'aws_ecs_service',
];

export type AwsConfigFileName = 'providers.tf.json' | 'backend.tf.json' | 'main.tf.json';

export type AwsGenerateInput = {
  candidate: Candidate;
  target: { kind: 'aws'; config: AwsTargetConfig };
  /** Resolved image per image marker: component name for builds and Postgres, image string for `$imageRef`. */
  images: Record<string, string>;
  /** SSM parameter ARN per secret key (`org:<name>` or `env:<name>`). */
  ssmArns: Record<string, string>;
  /** Object key of the state, `envs/<orgId>/<envId>/terraform.tfstate`. */
  stateKey: string;
  /** Relative directory that holds the module copies, for example `./modules`. */
  modulesDir: string;
};

const PATTERNS = {
  namePrefix: /^cf-[a-z0-9-]{3,40}$/,
  vpcId: /^vpc-[0-9a-f]{8,17}$/,
  subnetId: /^subnet-[0-9a-f]{8,17}$/,
  securityGroupRef: /^\$\{module\.env\.security_group_id\}$/,
  cidr: /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\/(?:3[0-2]|[12]?\d)$/,
  label: /^[a-z][a-z0-9._-]{0,62}$/,
  component: /^(?:[a-z][a-z0-9-]{0,18}[a-z0-9]|[a-z])$/,
  envName: /^[A-Za-z_][A-Za-z0-9_]*$/,
  stateKey: /^envs\/[0-9a-f-]{36}\/[0-9a-f-]{36}\/terraform\.tfstate$/,
  ssmArn: /^arn:aws:ssm:ap-south-1:\d{12}:parameter\/cloudforge\/[^\s"]+$/,
  modulesDir: /^\.\/[A-Za-z0-9._/-]+$/,
  bucket: /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/,
} as const;

const CPU_UNITS = [256, 512, 1024, 2048, 4096];
const CAPACITY_PROVIDERS = ['FARGATE', 'FARGATE_SPOT'];

type Marker = Record<string, unknown>;
type Ctx = {
  envId: string;
  labels: Record<string, string>;
  images: Record<string, string>;
  ssmArns: Record<string, string>;
  ecrUri: string;
  containersSeen: boolean;
};

export function generateAwsTerraformConfig(input: AwsGenerateInput): Record<AwsConfigFileName, unknown> {
  const { candidate, target, images, ssmArns, stateKey, modulesDir } = input;
  // Checked at runtime too: callers outside TypeScript can pass any kind.
  const targetKind: string = target.kind;
  const candidateKind: string = candidate.ir.target.kind;
  const configKind: string = target.config.kind;
  if (targetKind !== 'aws' || configKind !== 'aws') throw new AwsGenerateError('target kind must be aws');
  if (candidateKind !== 'aws') throw new AwsGenerateError('candidate is not an aws plan');
  if (!PATTERNS.modulesDir.test(modulesDir))
    throw new AwsGenerateError('modules directory is not a relative path');
  if (!PATTERNS.stateKey.test(stateKey)) throw new AwsGenerateError('state key has an unexpected shape');
  const config = target.config;
  if (!PATTERNS.bucket.test(config.stateBucket)) throw new AwsGenerateError('state bucket name is not valid');

  const labels = candidate.ir.labels;
  const envId = labels['cloudforge.env'] ?? '';
  if (stateKey !== `envs/${labels['cloudforge.org'] ?? ''}/${envId}/terraform.tfstate`) {
    throw new AwsGenerateError('state key does not name this organization and environment');
  }
  for (const resource of candidate.ir.resources) {
    if (!AWS_RESOURCE_TYPES.includes(resource.type)) {
      throw new AwsGenerateError('plan contains a resource type that aws may not create');
    }
  }
  for (const [key, value] of Object.entries(labels)) {
    if (!PATTERNS.label.test(key) || typeof value !== 'string')
      throw new AwsGenerateError('label is not valid');
  }

  const instances = [...candidate.ir.moduleInstances].sort((a, b) =>
    compareCodePoints(a.instance, b.instance),
  );
  const known = new Set(instances.map((i) => i.instance));
  const ctx: Ctx = { envId, labels, images, ssmArns, ecrUri: config.ecrRepositoryUri, containersSeen: false };
  const modules: Record<string, unknown> = {};
  for (const instance of instances) {
    if (instance.moduleId !== 'aws-env-base' && instance.moduleId !== 'aws-ecs-env-task') {
      throw new AwsGenerateError('module is not an aws module');
    }
    if (
      !PATTERNS.component.test(instance.instance) &&
      instance.instance !== 'env' &&
      instance.instance !== 'task'
    ) {
      throw new AwsGenerateError('module instance name is not valid');
    }
    const rendered =
      instance.moduleId === 'aws-env-base'
        ? renderEnvBase(instance.inputs, config)
        : renderEcsTask(instance.inputs, ctx, known);
    modules[instance.instance] = { source: `${modulesDir}/${instance.moduleId}`, ...rendered };
  }
  if (!modules.env || !modules.task)
    throw new AwsGenerateError('an aws environment needs the env and task modules');
  if (!ctx.containersSeen) throw new AwsGenerateError('an aws environment needs at least one container');

  return {
    'providers.tf.json': {
      terraform: {
        required_providers: { aws: { source: 'hashicorp/aws', version: AWS_PROVIDER_CONSTRAINT } },
        required_version: AWS_REQUIRED_TERRAFORM,
      },
      provider: {
        aws: {
          region: AWS_REGION,
          allowed_account_ids: [config.accountId],
          default_tags: { tags: labels },
        },
      },
    },
    'backend.tf.json': {
      terraform: {
        backend: {
          s3: {
            bucket: config.stateBucket,
            key: stateKey,
            region: AWS_REGION,
            use_lockfile: true,
            encrypt: true,
          },
        },
      },
    },
    'main.tf.json': { module: modules },
  };
}

function renderEnvBase(inputs: Record<string, unknown>, config: AwsTargetConfig): Record<string, unknown> {
  const publicPorts = plainNumberMap(inputs.public_ports);
  const cidrs = list(inputs.ingress_cidrs).map((cidr) => {
    if (typeof cidr !== 'string' || !PATTERNS.cidr.test(cidr))
      throw new AwsGenerateError('ingress CIDR is not valid');
    return cidr;
  });
  if (Object.keys(publicPorts).length > 0 && cidrs.length === 0) {
    throw new AwsGenerateError('a public component needs at least one ingress CIDR');
  }
  const allowPublic = inputs.allow_public_internet;
  if (typeof allowPublic !== 'boolean') throw new AwsGenerateError('allow_public_internet must be a boolean');
  if (cidrs.includes('0.0.0.0/0') && !allowPublic) {
    throw new AwsGenerateError('0.0.0.0/0 needs allow_public_internet');
  }
  if (allowPublic !== config.allowPublicInternet) {
    throw new AwsGenerateError('allow_public_internet does not match the target');
  }
  return {
    name_prefix: text(inputs.name_prefix, PATTERNS.namePrefix),
    vpc_id: text(inputs.vpc_id, PATTERNS.vpcId),
    public_ports: publicPorts,
    ingress_cidrs: cidrs.map((cidr) => escapeTerraformString(cidr)),
    allow_public_internet: allowPublic,
    log_retention_days: config.logRetentionDays,
    tags: tagMap(inputs.tags),
  };
}

function renderEcsTask(
  inputs: Record<string, unknown>,
  ctx: Ctx,
  known: ReadonlySet<string>,
): Record<string, unknown> {
  if (inputs.region !== AWS_REGION) throw new AwsGenerateError('region must be ap-south-1');
  const containers = list(inputs.containers).map((entry) => renderContainer(entry, ctx));
  ctx.containersSeen = containers.length > 0;
  if (!known.has('env')) throw new AwsGenerateError('the task module needs the env module');
  return {
    name_prefix: text(inputs.name_prefix, PATTERNS.namePrefix),
    cluster_arn: text(inputs.cluster_arn, /^arn:aws:ecs:ap-south-1:\d{12}:cluster\/[A-Za-z0-9_-]+$/),
    subnet_ids: list(inputs.subnet_ids).map((id) => text(id, PATTERNS.subnetId)),
    security_group_id: moduleRef(inputs.security_group_id, 'security_group_id', known),
    execution_role_arn: text(inputs.execution_role_arn, /^arn:aws:iam::\d{12}:role\/[A-Za-z0-9+=,.@_/-]+$/),
    task_cpu: oneOf(inputs.task_cpu, CPU_UNITS),
    task_memory: integer(inputs.task_memory, 512, 30720),
    capacity_provider: oneOfStrings(inputs.capacity_provider, CAPACITY_PROVIDERS),
    region: AWS_REGION,
    log_group_name: moduleRef(inputs.log_group_name, 'log_group_name', known),
    tags: tagMap(inputs.tags),
    containers,
  };
}

function renderContainer(entry: unknown, ctx: Ctx): Record<string, unknown> {
  if (!isRecord(entry)) throw new AwsGenerateError('container entry is not valid');
  if (typeof entry.name !== 'string' || !PATTERNS.component.test(entry.name)) {
    throw new AwsGenerateError('container name is not valid');
  }
  const health = isRecord(entry.health) ? entry.health : null;
  if (health === null || typeof health.kind !== 'string')
    throw new AwsGenerateError('container health is not valid');
  const dependsOn = list(entry.depends_on).map((dep) => {
    if (typeof dep !== 'string' || !PATTERNS.component.test(dep))
      throw new AwsGenerateError('dependency is not valid');
    return dep;
  });
  return {
    name: entry.name,
    image: renderImage(entry.image, ctx),
    cpu: integer(entry.cpu, 0, 4096),
    memory: integer(entry.memory, 1, 30720),
    port: integer(entry.port, 1024, 65535),
    environment: plainMap(entry.environment),
    secrets: secretMap(entry.secrets, ctx),
    health: {
      kind: text(health.kind, /^(?:http|postgres)$/),
      path: escapeTerraformString(typeof health.path === 'string' ? health.path : ''),
      interval: integer(health.interval, 1, 300),
      timeout: integer(health.timeout, 1, 300),
      start_period: integer(health.start_period, 0, 600),
    },
    depends_on: dependsOn,
  };
}

/** Resolves an image marker to its ECR digest reference. External images (`$imageRef`) are rejected on aws. */
function renderImage(value: unknown, ctx: Ctx): string {
  const marker = asMarker(value);
  let key: string;
  if (typeof marker.$buildRef === 'string') key = marker.$buildRef;
  else if (typeof marker.$postgresImage === 'string') key = marker.$postgresImage;
  else if (typeof marker.$imageRef === 'string') {
    throw new AwsGenerateError('external images are not allowed on aws; build the component instead');
  } else throw new AwsGenerateError('image input must be an image reference');
  const resolved = ctx.images[key];
  if (resolved === undefined) throw new AwsGenerateError(`no resolved image for "${key}"`);
  try {
    return escapeTerraformString(assertEcrDigestRef(resolved, ctx.ecrUri));
  } catch (error) {
    throw new AwsGenerateError(error instanceof Error ? error.message : 'image reference is not valid');
  }
}

/** Secrets become `name => SSM parameter ARN`. The ARN must name the parameter this environment owns. */
function secretMap(value: unknown, ctx: Ctx): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of list(value)) {
    if (!isRecord(entry) || typeof entry.name !== 'string' || typeof entry.secretKey !== 'string') {
      throw new AwsGenerateError('secret entry is not valid');
    }
    if (!PATTERNS.envName.test(entry.name)) throw new AwsGenerateError('secret variable name is not valid');
    const arn = ctx.ssmArns[entry.secretKey];
    if (arn === undefined || !PATTERNS.ssmArn.test(arn)) {
      throw new AwsGenerateError('secret has no SSM parameter ARN');
    }
    const expected = ssmParameterName(ctx.envId, entry.secretKey);
    if (!arn.endsWith(`:parameter${expected}`))
      throw new AwsGenerateError('SSM ARN does not name this environment secret');
    out[entry.name] = escapeTerraformString(arn);
  }
  return out;
}

/** Module output reference such as `${module.env.security_group_id}`. Only the named output of a known module. */
function moduleRef(value: unknown, output: string, known: ReadonlySet<string>): string {
  const marker = asMarker(value);
  if (marker.$moduleOutput !== `env.${output}`)
    throw new AwsGenerateError('input must reference the env module');
  if (!known.has('env')) throw new AwsGenerateError('the env module is missing');
  return `\${module.env.${output}}`;
}

function text(value: unknown, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value))
    throw new AwsGenerateError('input does not match its pattern');
  return escapeTerraformString(value);
}

function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new AwsGenerateError(`input must be an integer from ${String(min)} to ${String(max)}`);
  }
  return value;
}

function oneOf(value: unknown, allowed: readonly number[]): number {
  if (typeof value !== 'number' || !allowed.includes(value))
    throw new AwsGenerateError(`input must be one of ${allowed.join(', ')}`);
  return value;
}

function oneOfStrings(value: unknown, allowed: readonly string[]): string {
  if (typeof value !== 'string' || !allowed.includes(value))
    throw new AwsGenerateError(`input must be one of ${allowed.join(', ')}`);
  return value;
}

function tagMap(value: unknown): Record<string, string> {
  if (!isRecord(value)) throw new AwsGenerateError('tag map is missing');
  const out: Record<string, string> = {};
  for (const key of Object.keys(value).sort(compareCodePoints)) {
    if (!PATTERNS.label.test(key)) throw new AwsGenerateError('tag name does not match its pattern');
    const entry = value[key];
    if (typeof entry !== 'string') throw new AwsGenerateError('tag value must be a string');
    out[key] = escapeTerraformString(entry);
  }
  return out;
}

function plainMap(value: unknown): Record<string, string> {
  if (!isRecord(value)) throw new AwsGenerateError('environment map is missing');
  const out: Record<string, string> = {};
  for (const key of Object.keys(value).sort(compareCodePoints)) {
    if (!PATTERNS.envName.test(key)) throw new AwsGenerateError('environment variable name is not valid');
    const entry = value[key];
    if (typeof entry !== 'string') throw new AwsGenerateError('environment value must be a string');
    out[key] = escapeTerraformString(entry);
  }
  return out;
}

function plainNumberMap(value: unknown): Record<string, number> {
  if (!isRecord(value)) throw new AwsGenerateError('public ports map is missing');
  const out: Record<string, number> = {};
  for (const key of Object.keys(value).sort(compareCodePoints)) {
    if (!PATTERNS.component.test(key)) throw new AwsGenerateError('public component name is not valid');
    out[key] = integer(value[key], 1024, 65535);
  }
  return out;
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new AwsGenerateError('input must be a list');
  return value;
}

function asMarker(value: unknown): Marker {
  if (!isRecord(value)) throw new AwsGenerateError('input must be a reference, not a literal');
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The provider and backend files with no module. A destroy of an environment whose plan is unknown plans against the
 * state alone, so Terraform removes every resource in it (same rule as the local_docker generator).
 */
export function generateAwsEmptyConfig(input: {
  target: { kind: 'aws'; config: AwsTargetConfig };
  stateKey: string;
}): Record<AwsConfigFileName, unknown> {
  const { config } = input.target;
  if (!PATTERNS.stateKey.test(input.stateKey))
    throw new AwsGenerateError('state key has an unexpected shape');
  return {
    'providers.tf.json': {
      terraform: {
        required_providers: { aws: { source: 'hashicorp/aws', version: AWS_PROVIDER_CONSTRAINT } },
        required_version: AWS_REQUIRED_TERRAFORM,
      },
      provider: { aws: { region: AWS_REGION, allowed_account_ids: [config.accountId] } },
    },
    'backend.tf.json': {
      terraform: {
        backend: {
          s3: {
            bucket: config.stateBucket,
            key: input.stateKey,
            region: AWS_REGION,
            use_lockfile: true,
            encrypt: true,
          },
        },
      },
    },
    'main.tf.json': {},
  };
}
