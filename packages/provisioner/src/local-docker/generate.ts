import type { Candidate } from '@cloudforge/compiler';
import { canonicalJson, sha256Hex } from '@cloudforge/core';
import { compareCodePoints } from '../sort.js';
import { escapeTerraformString } from '../terraform/escape.js';
import type { ImageRef, ProvisionerTarget } from '../types.js';

/**
 * Builds the Terraform JSON configuration for a local_docker environment (TERRAFORM_EXECUTION section 5,
 * MODULE_CATALOG section 2.2). Every input is checked against the module variable rules before any file is
 * written, so a bad value fails here and never reaches Terraform.
 *
 * @see docs/specs/TERRAFORM_EXECUTION.md#5-generated-configuration
 * @see docs/specs/MODULE_CATALOG.md#22-local-docker-inframoduleslocal-docker-provider-kreuzwerkerdocker--45
 */

export class GenerateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GenerateError';
  }
}

export const PROVIDER_CONSTRAINT = '~> 4.5.0';
export const REQUIRED_TERRAFORM = '~> 1.16.0';
/** The only resource types a local_docker environment may create (MODULE_CATALOG section 3). */
export const LOCAL_DOCKER_RESOURCE_TYPES: readonly string[] = ['docker_network', 'docker_container'];

export type ConfigFileName = 'providers.tf.json' | 'backend.tf.json' | 'variables.tf.json' | 'main.tf.json';

export type GenerateInput = {
  candidate: Candidate;
  target: ProvisionerTarget;
  images: ImageRef[];
  paths: { stateFile: string; modulesDir: string };
};

const PATTERNS = {
  containerName: /^cf-[a-z0-9-]{3,55}$/,
  networkName: /^cf-[a-z0-9-]{3,40}$/,
  component: /^(?:[a-z][a-z0-9-]{0,18}[a-z0-9]|[a-z])$/,
  imageDigest: /^sha256:[0-9a-f]{64}$/,
  envName: /^[A-Za-z_][A-Za-z0-9_]*$/,
  labelKey: /^[a-z][a-z0-9._-]{0,62}$/,
  secretKey: /^(?:org|env):[A-Za-z][A-Za-z0-9_-]{0,127}$/,
  dbIdent: /^[a-z_][a-z0-9_]{0,62}$/,
  healthPath: /^\/[A-Za-z0-9._~/-]*$/,
  modulesDir: /^\.\/[A-Za-z0-9._/-]+$/,
  moduleOutputName: /^[a-z_]+$/,
  moduleInstance: /^[a-z][a-z0-9-]*$/,
} as const;

const CPU_SHARES = [256, 512, 1024];
const MEMORY_MB = [512, 1024, 2048];

/** Input keys per module, exactly as MODULE_CATALOG section 2.2 names them. */
const MODULE_INPUTS: Readonly<Record<string, readonly string[]>> = {
  'ld-network': ['name', 'labels'],
  'ld-container-service': [
    'name',
    'image_id',
    'network_name',
    'alias',
    'port',
    'publish',
    'cpu_shares',
    'memory_mb',
    'environment',
    'secret_environment',
    'health_path',
    'health_interval_s',
    'health_timeout_s',
    'health_start_period_s',
    'labels',
  ],
  'ld-postgres': [
    'name',
    'image_id',
    'network_name',
    'alias',
    'cpu_shares',
    'memory_mb',
    'database',
    'user',
    'password',
    'labels',
  ],
};

type Marker = Record<string, unknown>;
type Images = readonly ImageRef[];

export function generateTerraformConfig(input: GenerateInput): Record<ConfigFileName, unknown> {
  const { candidate, target, images, paths } = input;
  if (target.kind !== 'local_docker') throw new GenerateError('target kind must be local_docker');
  if (candidate.ir.target.kind !== 'local_docker')
    throw new GenerateError('candidate is not a local_docker plan');
  checkPaths(paths);
  for (const resource of candidate.ir.resources) {
    if (!LOCAL_DOCKER_RESOURCE_TYPES.includes(resource.type)) {
      throw new GenerateError('plan contains a resource type that local_docker may not create');
    }
  }

  // Sorting by instance name makes the output independent of the order in the candidate.
  const instances = [...candidate.ir.moduleInstances].sort((a, b) =>
    compareCodePoints(a.instance, b.instance),
  );
  const known = new Set(instances.map((instance) => instance.instance));
  for (const instance of instances) {
    if (!Object.hasOwn(MODULE_INPUTS, instance.moduleId))
      throw new GenerateError('module is not a local_docker module');
    if (!PATTERNS.moduleInstance.test(instance.instance))
      throw new GenerateError('module instance name is not valid');
    if (instance.moduleId === 'ld-network') {
      if (instance.instance !== 'env' || instance.component !== null) {
        throw new GenerateError('the network module must be the environment instance');
      }
    } else if (instance.component === null || instance.instance !== instance.component) {
      throw new GenerateError('component module instance must be named after its component');
    }
  }

  const modules: Record<string, unknown> = {};
  const outputs: Record<string, unknown> = {};
  const ctx: Ctx = { known, images };
  for (const instance of instances) {
    const allowed = MODULE_INPUTS[instance.moduleId] ?? [];
    for (const key of Object.keys(instance.inputs)) {
      if (!allowed.includes(key)) throw new GenerateError(`unexpected input for ${instance.moduleId}`);
    }
    for (const key of allowed) {
      if (!Object.hasOwn(instance.inputs, key))
        throw new GenerateError(`missing input for ${instance.moduleId}`);
    }
    const block: Record<string, unknown> = {
      source: `${paths.modulesDir}/${instance.moduleId}`,
      ...renderInputs(instance.moduleId, instance.inputs, ctx),
    };
    const dependsOn = [...(instance.dependsOn ?? [])].sort(compareCodePoints);
    if (dependsOn.length > 0) {
      block.depends_on = dependsOn.map((name) => {
        if (!known.has(name)) throw new GenerateError('depends_on names an unknown module instance');
        return `module.${name}`;
      });
    }
    modules[instance.instance] = block;
    if (instance.moduleId === 'ld-container-service' && instance.inputs.publish === true) {
      outputs[`${instance.component ?? instance.instance}_host_port`] = {
        value: `\${module.${instance.instance}.host_port}`,
      };
    }
  }

  const main: Record<string, unknown> = { module: modules };
  if (Object.keys(outputs).length > 0) main.output = outputs;

  return { ...baseFiles(paths), 'main.tf.json': main };
}

/**
 * The same provider, backend and variable files with no module. A destroy of an environment whose plan is
 * unknown (an orphan) plans against the state alone, so Terraform removes every resource in it.
 */
export function generateEmptyConfig(paths: GenerateInput['paths']): Record<ConfigFileName, unknown> {
  checkPaths(paths);
  return { ...baseFiles(paths), 'main.tf.json': {} };
}

function baseFiles(paths: GenerateInput['paths']): Omit<Record<ConfigFileName, unknown>, 'main.tf.json'> {
  return {
    'providers.tf.json': {
      terraform: {
        required_providers: { docker: { source: 'kreuzwerker/docker', version: PROVIDER_CONSTRAINT } },
        required_version: REQUIRED_TERRAFORM,
      },
      provider: { docker: {} },
    },
    'backend.tf.json': {
      terraform: { backend: { local: { path: escapeTerraformString(paths.stateFile) } } },
    },
    'variables.tf.json': {
      variable: { cf_secrets: { default: {}, sensitive: true, type: 'map(string)' } },
    },
  };
}

/**
 * Serializes each file as canonical JSON (keys in code-point order) with one trailing newline. The digest is
 * SHA-256 over the sorted list of file names and contents, so equal inputs give equal digests.
 */
export function serializeConfig(files: Record<string, unknown>): {
  files: Record<string, string>;
  configDigest: string;
} {
  const names = Object.keys(files).sort(compareCodePoints);
  const out: Record<string, string> = {};
  for (const name of names) out[name] = `${canonicalJson(files[name])}\n`;
  const configDigest = sha256Hex(canonicalJson(names.map((name) => [name, out[name]])));
  return { files: out, configDigest };
}

type Ctx = { known: ReadonlySet<string>; images: Images };

function renderInputs(moduleId: string, inputs: Record<string, unknown>, ctx: Ctx): Record<string, unknown> {
  switch (moduleId) {
    case 'ld-network':
      return {
        name: text(inputs.name, PATTERNS.networkName),
        labels: labels(inputs.labels),
      };
    case 'ld-container-service':
      return {
        name: text(inputs.name, PATTERNS.containerName),
        image_id: text(resolveImage(inputs.image_id, ctx), PATTERNS.imageDigest),
        network_name: networkRef(inputs.network_name, ctx),
        alias: text(inputs.alias, PATTERNS.component),
        port: integer(inputs.port, 1024, 65535),
        publish: bool(inputs.publish),
        cpu_shares: oneOf(inputs.cpu_shares, CPU_SHARES),
        memory_mb: oneOf(inputs.memory_mb, MEMORY_MB),
        environment: environment(inputs.environment),
        secret_environment: secretEnvironment(inputs.secret_environment),
        health_path: text(inputs.health_path, PATTERNS.healthPath),
        health_interval_s: integer(inputs.health_interval_s, 1, 300),
        health_timeout_s: integer(inputs.health_timeout_s, 1, 300),
        health_start_period_s: integer(inputs.health_start_period_s, 0, 600),
        labels: labels(inputs.labels),
      };
    case 'ld-postgres':
      return {
        name: text(inputs.name, PATTERNS.containerName),
        image_id: text(resolveImage(inputs.image_id, ctx), PATTERNS.imageDigest),
        network_name: networkRef(inputs.network_name, ctx),
        alias: text(inputs.alias, PATTERNS.component),
        cpu_shares: oneOf(inputs.cpu_shares, CPU_SHARES),
        memory_mb: oneOf(inputs.memory_mb, MEMORY_MB),
        database: text(inputs.database, PATTERNS.dbIdent),
        user: text(inputs.user, PATTERNS.dbIdent),
        password: secretRef(inputs.password),
        labels: labels(inputs.labels),
      };
    default:
      throw new GenerateError('module is not a local_docker module');
  }
}

/** A string that must match `pattern`. The value is escaped too, so a match can never carry `${`. */
function text(value: unknown, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value))
    throw new GenerateError('input does not match its pattern');
  return escapeTerraformString(value);
}

function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new GenerateError(`input must be an integer from ${String(min)} to ${String(max)}`);
  }
  return value;
}

function oneOf(value: unknown, allowed: readonly number[]): number {
  if (typeof value !== 'number' || !allowed.includes(value)) {
    throw new GenerateError(`input must be one of ${allowed.join(', ')}`);
  }
  return value;
}

function bool(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new GenerateError('input must be a boolean');
  return value;
}

function labels(value: unknown): Record<string, string> {
  return plainMap(value, PATTERNS.labelKey, 'label');
}

function environment(value: unknown): Record<string, string> {
  return plainMap(value, PATTERNS.envName, 'environment variable');
}

function plainMap(value: unknown, keyPattern: RegExp, what: string): Record<string, string> {
  if (!isRecord(value)) throw new GenerateError(`${what} map is missing`);
  const out: Record<string, string> = {};
  for (const key of Object.keys(value).sort(compareCodePoints)) {
    if (!keyPattern.test(key)) throw new GenerateError(`${what} name does not match its pattern`);
    const entry = value[key];
    if (typeof entry !== 'string') throw new GenerateError(`${what} value must be a string`);
    out[key] = escapeTerraformString(entry);
  }
  return out;
}

/** `secret_environment` arrives as `{ name, secretKey }` entries and becomes a map of secret references. */
function secretEnvironment(value: unknown): Record<string, string> {
  if (!Array.isArray(value)) throw new GenerateError('secret environment must be a list');
  const out: Record<string, string> = {};
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.name !== 'string' || typeof entry.secretKey !== 'string') {
      throw new GenerateError('secret environment entry is not valid');
    }
    if (!PATTERNS.envName.test(entry.name)) throw new GenerateError('secret environment name is not valid');
    if (!PATTERNS.secretKey.test(entry.secretKey))
      throw new GenerateError('secret key does not match its pattern');
    out[entry.name] = secretText(entry.secretKey);
  }
  return out;
}

function secretRef(value: unknown): string {
  const marker = asMarker(value);
  if (typeof marker.$secretKey !== 'string' || !PATTERNS.secretKey.test(marker.$secretKey)) {
    throw new GenerateError('secret key does not match its pattern');
  }
  return secretText(marker.$secretKey);
}

/** The key is checked against the pattern first, so it cannot close the quoted reference early. */
function secretText(key: string): string {
  return `\${var.cf_secrets["${key}"]}`;
}

function networkRef(value: unknown, ctx: Ctx): string {
  const marker = asMarker(value);
  if (typeof marker.$moduleOutput !== 'string')
    throw new GenerateError('network name must be a module output');
  const [instance, output, extra] = marker.$moduleOutput.split('.');
  if (
    instance === undefined ||
    output === undefined ||
    extra !== undefined ||
    !ctx.known.has(instance) ||
    !PATTERNS.moduleOutputName.test(output)
  ) {
    throw new GenerateError('module output reference is not valid');
  }
  return `\${module.${instance}.${output}}`;
}

/** Resolves an image marker to its digest. The digest must match `sha256:<64 hex>` before it is used. */
function resolveImage(value: unknown, ctx: Ctx): string {
  const marker = asMarker(value);
  let kind: ImageRef['kind'];
  let component: string;
  if (typeof marker.$buildRef === 'string') {
    kind = 'container';
    component = marker.$buildRef;
  } else if (typeof marker.$imageRef === 'string') {
    kind = 'container';
    component = marker.$imageRef;
  } else if (typeof marker.$postgresImage === 'string') {
    kind = 'postgres';
    component = marker.$postgresImage;
  } else {
    throw new GenerateError('image input must be an image reference');
  }
  const found = ctx.images.filter((image) => image.kind === kind && image.component === component);
  if (found.length === 0) {
    throw new GenerateError(
      `no resolved ${kind} image for "${component}": the image reference has no entry in the resolved image list`,
    );
  }
  if (found.length > 1) {
    throw new GenerateError(`more than one resolved ${kind} image for "${component}"`);
  }
  const digest = found[0]?.digest ?? '';
  if (!PATTERNS.imageDigest.test(digest)) throw new GenerateError('image digest is not a sha256 image ID');
  return digest;
}

function checkPaths(paths: GenerateInput['paths']): void {
  if (!PATTERNS.modulesDir.test(paths.modulesDir))
    throw new GenerateError('modules directory is not a relative path');
  if (!paths.stateFile.startsWith('/')) throw new GenerateError('state file must be an absolute path');
}

function asMarker(value: unknown): Marker {
  if (!isRecord(value)) throw new GenerateError('input must be a reference, not a literal');
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
