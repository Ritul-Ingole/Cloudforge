import { join } from 'node:path';

/**
 * What the Terraform child process may see. Nothing else from the parent environment is passed on.
 *
 * @see docs/specs/TERRAFORM_EXECUTION.md#7-process-execution-terraform-runner
 */
export type TerraformEnv = {
  kind: 'local_docker' | 'aws';
  pluginCacheDir: string;
  /** PATH for the child. The provisioner does not read process.env (packages/config owns it). Defaults to a fixed system path. */
  path?: string;
  dockerHost?: string;
  aws?: { accessKeyId: string; secretAccessKey: string; sessionToken: string; region: string };
  /** JSON for `TF_VAR_cf_secrets`. The runner passes it to `apply-plan` only. */
  secretsJson?: string;
};

export const DEFAULT_TERRAFORM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

/**
 * The child environment for one command, allowlist only. `TF_LOG` is never set. `HOME` points into the
 * workdir so the CLI does not read the operator's home directory.
 */
export function buildTerraformEnv(workdir: string, env: TerraformEnv): Record<string, string> {
  const out: Record<string, string> = {
    PATH: env.path ?? DEFAULT_TERRAFORM_PATH,
    HOME: join(workdir, '.home'),
    TF_IN_AUTOMATION: '1',
    TF_INPUT: '0',
    CHECKPOINT_DISABLE: '1',
    TF_PLUGIN_CACHE_DIR: env.pluginCacheDir,
  };
  if (env.kind === 'local_docker') {
    if (env.dockerHost !== undefined) out.DOCKER_HOST = env.dockerHost;
    if (env.secretsJson !== undefined) out.TF_VAR_cf_secrets = env.secretsJson;
  }
  if (env.kind === 'aws' && env.aws !== undefined) {
    out.AWS_ACCESS_KEY_ID = env.aws.accessKeyId;
    out.AWS_SECRET_ACCESS_KEY = env.aws.secretAccessKey;
    out.AWS_SESSION_TOKEN = env.aws.sessionToken;
    out.AWS_REGION = env.aws.region;
  }
  return out;
}

/**
 * The commands that receive `TF_VAR_cf_secrets`: plans (so the generated config can read the secrets) and
 * `apply-plan`. Other commands never see secret values.
 */
export function secretsAllowedFor(cmd: string): boolean {
  return cmd === 'plan' || cmd === 'plan-destroy' || cmd === 'apply-plan';
}

/** Every secret value in play: the AWS credentials and each string leaf of `secretsJson`. */
export function secretValuesOf(env: TerraformEnv): string[] {
  const values: string[] = [];
  if (env.aws !== undefined) values.push(env.aws.accessKeyId, env.aws.secretAccessKey, env.aws.sessionToken);
  if (env.secretsJson !== undefined) {
    try {
      collectStrings(JSON.parse(env.secretsJson), values);
    } catch {
      values.push(env.secretsJson);
    }
  }
  return values;
}

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, out);
  else if (value !== null && typeof value === 'object')
    for (const item of Object.values(value)) collectStrings(item, out);
}
