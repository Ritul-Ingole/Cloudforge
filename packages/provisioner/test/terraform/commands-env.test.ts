import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  COMMAND_SPECS,
  buildTerraformEnv,
  runTerraform,
  secretValuesOf,
  type TerraformCommand,
} from '../../src/index.js';
import { AWS_ENV, LOCAL_ENV, makeFakeTerraform } from './helpers.js';

const W = '/work';

describe('Terraform command argv', () => {
  it('T-TF-01 builds the exact argv for every allowlisted command', () => {
    const expected: Record<TerraformCommand, string[]> = {
      version: ['version', '-json'],
      init: ['-chdir=/work', 'init', '-input=false', '-no-color', '-lockfile=readonly'],
      validate: ['-chdir=/work', 'validate', '-no-color', '-json'],
      plan: [
        '-chdir=/work',
        'plan',
        '-input=false',
        '-no-color',
        '-lock-timeout=60s',
        '-detailed-exitcode',
        '-out=tfplan',
      ],
      'plan-destroy': [
        '-chdir=/work',
        'plan',
        '-input=false',
        '-no-color',
        '-lock-timeout=60s',
        '-detailed-exitcode',
        '-destroy',
        '-out=tfplan',
      ],
      'plan-refresh': [
        '-chdir=/work',
        'plan',
        '-input=false',
        '-no-color',
        '-lock-timeout=60s',
        '-detailed-exitcode',
        '-refresh-only',
        '-out=refresh.tfplan',
      ],
      'show-plan': ['-chdir=/work', 'show', '-json', '-no-color', 'tfplan'],
      'apply-plan': ['-chdir=/work', 'apply', '-input=false', '-no-color', '-lock-timeout=60s', 'tfplan'],
      'providers-schema': ['-chdir=/work', 'providers', 'schema', '-json'],
    };
    for (const [cmd, argv] of Object.entries(expected)) {
      const spec = COMMAND_SPECS[cmd as TerraformCommand];
      expect(spec.argv(W, 'tfplan'), cmd).toEqual(argv);
    }
  });

  it('T-TF-01 rejects a subcommand outside the allowlist at run time', async () => {
    const fake = makeFakeTerraform(() => ({}));
    await expect(
      runTerraform('force-unlock' as TerraformCommand, {
        workdir: fake.workdir,
        env: LOCAL_ENV,
        signal: new AbortController().signal,
        onLine: () => undefined,
        bin: fake.bin,
      }),
    ).rejects.toThrow(/not allowed/);
  });

  it('T-TF-01 rejects a plan file name that could be read as an option', async () => {
    const fake = makeFakeTerraform(() => ({}));
    await expect(
      runTerraform('apply-plan', {
        workdir: fake.workdir,
        env: LOCAL_ENV,
        signal: new AbortController().signal,
        onLine: () => undefined,
        bin: fake.bin,
        planFile: '-auto-approve',
      }),
    ).rejects.toThrow(/plan file/);
  });
});

describe('Terraform child environment', () => {
  it('T-TF-01 builds a local_docker environment from the allowlist only', () => {
    const env = buildTerraformEnv('/data/work', { ...LOCAL_ENV, secretsJson: '{"db":"x"}' });
    expect(env).toEqual({
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: join('/data/work', '.home'),
      TF_IN_AUTOMATION: '1',
      TF_INPUT: '0',
      CHECKPOINT_DISABLE: '1',
      TF_PLUGIN_CACHE_DIR: '/tmp/cf-plugin-cache',
      DOCKER_HOST: 'unix:///var/run/docker.sock',
      TF_VAR_cf_secrets: '{"db":"x"}',
    });
    expect(env).not.toHaveProperty('TF_LOG');
  });

  it('T-TF-01 builds an aws environment with credentials and no Docker or secrets variables', () => {
    const env = buildTerraformEnv('/data/work', {
      ...AWS_ENV,
      dockerHost: 'unix:///x',
      secretsJson: '{}',
      path: '/opt/bin',
    });
    expect(env.PATH).toBe('/opt/bin');
    expect(env.AWS_ACCESS_KEY_ID).toBe('AKIAIOSFODNN7EXAMPLE');
    expect(env.AWS_SECRET_ACCESS_KEY).toBe('wJalrXUtnFEMI/K7MDENG');
    expect(env.AWS_SESSION_TOKEN).toBe('FQoGZXIvYXdzEXAMPLETOKEN');
    expect(env.AWS_REGION).toBe('ap-south-1');
    expect(env).not.toHaveProperty('DOCKER_HOST');
    expect(env).not.toHaveProperty('TF_VAR_cf_secrets');
    expect(env).not.toHaveProperty('TF_LOG');
  });

  it('T-TF-01 lists every secret value, including string leaves of secretsJson', () => {
    const values = secretValuesOf({ ...AWS_ENV, secretsJson: '{"a":{"password":"p1"},"list":["p2",3]}' });
    expect(values).toEqual(
      expect.arrayContaining(['AKIAIOSFODNN7EXAMPLE', 'wJalrXUtnFEMI/K7MDENG', 'p1', 'p2']),
    );
    expect(values).not.toContain('3');
  });
});
