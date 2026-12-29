#!/usr/bin/env node
/**
 * Terraform checks for the local_docker modules (CF-063). Run with `pnpm tf:check`.
 *
 * 1. Finds the Terraform binary: TERRAFORM_BIN, then .cloudforge/tools/terraform/1.16.7/terraform, then
 *    `terraform` on PATH. The version must be on the pinned minor line (1.16). Anything else stops the run.
 * 2. `terraform fmt -check -recursive` over the module directory.
 * 3. `init -lockfile=readonly` and `validate` for each module, in a temporary root that calls it with valid
 *    values.
 * 4. The same for each committed golden configuration, with the committed lock file. The golden files are
 *    the generator output (test/local-docker), and the hostile set holds template text in values.
 *
 * It never skips a check. A missing binary, a wrong version, or no network for the provider stops the run
 * with a message.
 *
 * @see docs/specs/MODULE_CATALOG.md#22-local-docker-inframoduleslocal-docker-provider-kreuzwerkerdocker--45
 */
import { spawn } from 'node:child_process';
import {
  accessSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkTerraformVersion } from '../packages/provisioner/src/index.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODULES_DIR = path.join(ROOT, 'infra/modules/local-docker');
const LOCK_FILE = path.join(ROOT, 'infra/provider-locks/local-docker/.terraform.lock.hcl');
const GOLDEN_DIR = path.join(ROOT, 'packages/provisioner/test/golden');
const PINNED_BIN = path.join(ROOT, '.cloudforge/tools/terraform/1.16.7/terraform');
const PLUGIN_CACHE = path.join(ROOT, '.cloudforge/tf-plugin-cache');
const EXPECTED_MINOR = '1.16';
// Module directories are relative to infra/modules. Local Docker modules use the local_docker lock file, AWS
// modules use the aws lock file (CF-083).
const MODULE_DIRS = {
  'ld-network': 'local-docker/network',
  'ld-container-service': 'local-docker/container-service',
  'ld-postgres': 'local-docker/postgres',
  'aws-env-base': 'aws/env-base',
  'aws-ecs-env-task': 'aws/ecs-env-task',
};
const LOCAL_MODULE_IDS = ['ld-network', 'ld-container-service', 'ld-postgres'];
const AWS_MODULE_IDS = ['aws-env-base', 'aws-ecs-env-task'];
const MODULE_IDS = Object.keys(MODULE_DIRS);
const AWS_LOCK_FILE = path.join(ROOT, 'infra/provider-locks/aws/.terraform.lock.hcl');
const AWS_MODULES_DIR = path.join(ROOT, 'infra/modules/aws');
// Golden sets: name, provider file and lock file, and the files the generator wrote for it.
const GOLDEN_SETS = [
  {
    name: 'notes-local',
    files: ['backend.tf.json', 'variables.tf.json', 'main.tf.json'],
    provider: 'local',
    mainFile: 'notes-local.main.tf.json',
    modules: LOCAL_MODULE_IDS,
  },
  {
    name: 'hostile-local',
    files: ['backend.tf.json', 'variables.tf.json', 'main.tf.json'],
    provider: 'local',
    modules: LOCAL_MODULE_IDS,
  },
  {
    name: 'notes-aws',
    files: ['backend.tf.json', 'main.tf.json'],
    provider: 'aws',
    modules: AWS_MODULE_IDS,
  },
];
// The AWS bootstrap root (CF-082): validated only, from a scratch copy, with no AWS access.
const BOOTSTRAP_DIR = path.join(ROOT, 'infra/bootstrap/aws');

/** Valid values for each module, used only by the per-module validate roots. */
const MODULE_CALLS = {
  'ld-network': { name: 'cf-tf-check-net', labels: { 'cloudforge.env': 'tf-check' } },
  'ld-container-service': {
    name: 'cf-tf-check-api',
    image_id: `sha256:${'a'.repeat(64)}`,
    network_name: 'cf-tf-check-net',
    alias: 'api',
    port: 8080,
    publish: true,
    cpu_shares: 256,
    memory_mb: 512,
    environment: { EXAMPLE: 'value' },
    secret_environment: {},
    health_path: '/healthz',
    health_interval_s: 5,
    health_timeout_s: 3,
    health_start_period_s: 20,
    labels: { 'cloudforge.env': 'tf-check' },
  },
  'aws-env-base': {
    name_prefix: 'cf-tf-check-aws',
    vpc_id: 'vpc-0123456789abcdef0',
    public_ports: { web: 8080 },
    ingress_cidrs: ['203.0.113.4/32'],
    allow_public_internet: false,
    log_retention_days: 3,
    tags: { 'cloudforge.env': 'tf-check' },
  },
  'aws-ecs-env-task': {
    name_prefix: 'cf-tf-check-aws',
    cluster_arn: 'arn:aws:ecs:ap-south-1:123456789012:cluster/cloudforge-sandbox',
    subnet_ids: ['subnet-01234567', 'subnet-89abcdef'],
    security_group_id: 'sg-0123456789abcdef0',
    execution_role_arn: 'arn:aws:iam::123456789012:role/cloudforge-ecs-execution',
    task_cpu: 256,
    task_memory: 512,
    capacity_provider: 'FARGATE',
    region: 'ap-south-1',
    log_group_name: '/cloudforge/cf-tf-check-aws',
    tags: { 'cloudforge.env': 'tf-check' },
    containers: [
      {
        name: 'api',
        image: `123456789012.dkr.ecr.ap-south-1.amazonaws.com/cloudforge-env@sha256:${'a'.repeat(64)}`,
        cpu: 256,
        memory: 512,
        port: 8080,
        environment: { EXAMPLE: 'value' },
        secrets: { DB_PASSWORD: 'arn:aws:ssm:ap-south-1:123456789012:parameter/cloudforge/env/db' },
        health: { kind: 'http', path: '/healthz', interval: 5, timeout: 3, start_period: 20 },
        depends_on: [],
      },
    ],
  },
  'ld-postgres': {
    name: 'cf-tf-check-db',
    image_id: `sha256:${'b'.repeat(64)}`,
    network_name: 'cf-tf-check-net',
    alias: 'db',
    cpu_shares: 256,
    memory_mb: 512,
    database: 'notes',
    user: 'notes',
    password: 'tf-check-only',
    labels: { 'cloudforge.env': 'tf-check' },
  },
};

/** AWS provider file for the AWS roots. Validation makes no AWS call; the region is only declared. */
const AWS_PROVIDERS = `${JSON.stringify(
  {
    terraform: {
      required_version: '~> 1.16.0',
      required_providers: { aws: { source: 'hashicorp/aws', version: '~> 6.75' } },
    },
    provider: { aws: { region: 'ap-south-1' } },
  },
  null,
  2,
)}\n`;

const fail = (message) => {
  console.error(`tf:check: FAILED: ${message}`);
  process.exit(1);
};

function resolveBinary() {
  const candidates = [];
  if (process.env.TERRAFORM_BIN) candidates.push(path.resolve(ROOT, process.env.TERRAFORM_BIN));
  candidates.push(PINNED_BIN);
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir !== '') candidates.push(path.join(dir, 'terraform'));
  }
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

function run(bin, args, cwd, env) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk.toString('utf8')));
    child.stderr.on('data', (chunk) => (output += chunk.toString('utf8')));
    child.on('error', (error) => resolve({ code: -1, output: error.message }));
    child.on('close', (code) => resolve({ code, output }));
  });
}

function tail(text, lines = 25) {
  return text.trim().split('\n').slice(-lines).join('\n');
}

async function main() {
  const bin = resolveBinary();
  if (bin === null) {
    fail(
      'no terraform binary. Set TERRAFORM_BIN, install 1.16.x under .cloudforge/tools/terraform/1.16.7/, or put terraform on PATH.',
    );
  }
  const version = await checkTerraformVersion(bin, EXPECTED_MINOR);
  if (version.version === null) fail(`could not read the version of ${bin}`);
  if (!version.ok)
    fail(`terraform ${version.version} is outside the pinned line ${EXPECTED_MINOR}.x; refusing to run`);
  console.log(`tf:check: terraform ${version.version} (${bin})`);

  mkdirSync(PLUGIN_CACHE, { recursive: true });
  const scratch = mkdtempSync(path.join(tmpdir(), 'cf-tf-check-'));
  const home = path.join(scratch, 'home');
  mkdirSync(home);
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    TF_PLUGIN_CACHE_DIR: PLUGIN_CACHE,
    TF_IN_AUTOMATION: '1',
    TF_INPUT: '0',
    CHECKPOINT_DISABLE: '1',
    // No AWS credential or config file is read by any Terraform run here (CF-082).
    AWS_CONFIG_FILE: '/dev/null',
    AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
  };

  try {
    // Formatting: every module file, recursively.
    const fmt = await run(bin, ['fmt', '-check', '-recursive', '-no-color', MODULES_DIR], ROOT, env);
    if (fmt.code !== 0) fail(`terraform fmt -check reports unformatted files:\n${tail(fmt.output)}`);
    const awsFmt = await run(bin, ['fmt', '-check', '-recursive', '-no-color', AWS_MODULES_DIR], ROOT, env);
    if (awsFmt.code !== 0)
      fail(`terraform fmt -check reports unformatted AWS module files:\n${tail(awsFmt.output)}`);
    console.log('tf:check: fmt OK');

    // Each module, in a root that calls it with valid values.
    const localProviders = readFileSync(path.join(GOLDEN_DIR, 'notes-local.providers.tf.json'));
    for (const moduleId of MODULE_IDS) {
      const isAws = AWS_MODULE_IDS.includes(moduleId);
      const root = path.join(scratch, `module-${moduleId}`);
      prepareRoot(root, isAws ? AWS_PROVIDERS : localProviders, isAws ? AWS_LOCK_FILE : LOCK_FILE);
      copyModule(moduleId, root);
      const main = {
        module: {
          [moduleId]: { source: `./modules/${moduleId}`, ...MODULE_CALLS[moduleId] },
        },
      };
      writeFileSync(path.join(root, 'main.tf.json'), `${JSON.stringify(main)}\n`);
      await initAndValidate(bin, root, env, `module ${moduleId}`);
    }

    // Each committed golden configuration, exactly as the generator wrote it.
    for (const set of GOLDEN_SETS) {
      const root = path.join(scratch, `golden-${set.name}`);
      const isAws = set.provider === 'aws';
      const providersJson = isAws
        ? AWS_PROVIDERS
        : readFileSync(path.join(GOLDEN_DIR, `${set.name}.providers.tf.json`));
      prepareRoot(root, providersJson, isAws ? AWS_LOCK_FILE : LOCK_FILE);
      for (const file of set.files) {
        const source =
          set.mainFile !== undefined && file === 'main.tf.json' ? set.mainFile : `${set.name}.${file}`;
        copyFileSync(path.join(GOLDEN_DIR, source), path.join(root, file));
      }
      for (const moduleId of set.modules) copyModule(moduleId, root);
      await initAndValidate(bin, root, env, `golden ${set.name}`);
    }
    // The AWS bootstrap root: format, then init without a backend and validate, from a scratch copy.
    const bootstrapFmt = await run(
      bin,
      ['fmt', '-check', '-recursive', '-no-color', BOOTSTRAP_DIR],
      ROOT,
      env,
    );
    if (bootstrapFmt.code !== 0)
      fail(`terraform fmt -check reports unformatted AWS bootstrap files:\n${tail(bootstrapFmt.output)}`);
    const bootstrap = path.join(scratch, 'bootstrap-aws');
    cpSync(BOOTSTRAP_DIR, bootstrap, {
      recursive: true,
      filter: (src) => path.basename(src) !== '.terraform',
    });
    await initAndValidate(bin, bootstrap, env, 'bootstrap aws');

    console.log('tf:check: OK');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function prepareRoot(root, providersJson, lockFile) {
  mkdirSync(path.join(root, 'modules'), { recursive: true });
  writeFileSync(path.join(root, 'providers.tf.json'), providersJson);
  copyFileSync(lockFile, path.join(root, '.terraform.lock.hcl'));
}

function copyModule(moduleId, root) {
  const dir = path.join(ROOT, 'infra/modules', MODULE_DIRS[moduleId]);
  if (!existsSync(dir)) fail(`module directory is missing: ${dir}`);
  cpSync(dir, path.join(root, 'modules', moduleId), { recursive: true });
}

async function initAndValidate(bin, root, env, label) {
  const init = await run(
    bin,
    ['init', '-input=false', '-no-color', '-lockfile=readonly', '-backend=false'],
    root,
    env,
  );
  if (init.code !== 0) {
    fail(
      `init failed for ${label} (the provider download needs network access, and the lock file must match):\n${tail(init.output)}`,
    );
  }
  const validate = await run(bin, ['validate', '-no-color'], root, env);
  if (validate.code !== 0) fail(`validate failed for ${label}:\n${tail(validate.output)}`);
  console.log(`tf:check: validate OK (${label})`);
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
