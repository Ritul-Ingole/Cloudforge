import { readFileSync } from 'node:fs';
import path from 'node:path';
import { canonicalJson } from '@cloudforge/core';
import { describe, expect, it } from 'vitest';
import { AwsGenerateError, generateAwsTerraformConfig, serializeConfig } from '../../src/index.js';
import { awsCandidate, awsImages, awsInput, awsTargetConfig, AWS_ECR, AWS_ENV, AWS_ORG } from './helpers.js';

const GOLDEN = path.resolve(import.meta.dirname, '../golden');
const canonicalFile = (file: string) =>
  `${canonicalJson(JSON.parse(readFileSync(file, 'utf8')) as unknown)}\n`;
type Candidate = ReturnType<typeof awsCandidate>;

function mutate(candidate: Candidate, instance: string, key: string, value: unknown): Candidate {
  const copy = structuredClone(candidate);
  const found = copy.ir.moduleInstances.find((i) => i.instance === instance);
  if (found === undefined) throw new Error(`no instance ${instance}`);
  found.inputs[key] = value;
  return copy;
}

describe('aws configuration generation (CF-083)', () => {
  it('the notes-aws golden holds the generator output in canonical form', () => {
    const { files } = serializeConfig(generateAwsTerraformConfig(awsInput(awsCandidate())));
    for (const name of ['providers', 'backend', 'main'] as const) {
      expect(canonicalFile(path.join(GOLDEN, `notes-aws.${name}.tf.json`))).toBe(files[`${name}.tf.json`]);
    }
  });

  it('AC-2: the S3 backend uses the lock file, encryption and the environment state key', () => {
    const backend = generateAwsTerraformConfig(awsInput(awsCandidate()))['backend.tf.json'] as {
      terraform: { backend: { s3: Record<string, unknown> } };
    };
    expect(backend.terraform.backend.s3).toEqual({
      bucket: awsTargetConfig().stateBucket,
      key: `envs/${AWS_ORG}/${AWS_ENV}/terraform.tfstate`,
      region: 'ap-south-1',
      use_lockfile: true,
      encrypt: true,
    });
  });

  it('AC-2: the provider pins the account and region, and sets the ownership labels as default tags', () => {
    const provider = generateAwsTerraformConfig(awsInput(awsCandidate()))['providers.tf.json'] as {
      provider: { aws: Record<string, unknown> };
    };
    const aws = provider.provider.aws as {
      region: string;
      allowed_account_ids: string[];
      default_tags: { tags: Record<string, string> };
    };
    expect(aws.region).toBe('ap-south-1');
    expect(aws.allowed_account_ids).toEqual(['123456789012']);
    expect(aws.default_tags.tags['cloudforge.env']).toBe(AWS_ENV);
    expect(aws.default_tags.tags['cloudforge.org']).toBe(AWS_ORG);
  });

  it('AC-2: container images are ECR digest references and secrets are SSM parameter ARNs only', () => {
    const main = JSON.stringify(generateAwsTerraformConfig(awsInput(awsCandidate()))['main.tf.json']);
    for (const digest of Object.values(awsImages())) expect(main).toContain(digest);
    expect(main).toContain(`arn:aws:ssm:ap-south-1:123456789012:parameter/cloudforge/${AWS_ENV}/`);
    // No marker of the intermediate representation and no value reaches the file.
    for (const marker of ['$secretKey', '$buildRef', '$imageRef', '$postgresImage', '$moduleOutput']) {
      expect(main, marker).not.toContain(marker);
    }
  });

  it('AC-2: template text in an environment value is escaped, so it is never evaluated', () => {
    const candidate = mutate(awsCandidate(), 'task', 'containers', [
      ...(
        (awsCandidate().ir.moduleInstances.find((i) => i.instance === 'task')?.inputs.containers ?? []) as {
          name: string;
          environment: Record<string, string>;
        }[]
      ).map((c, index) =>
        index === 0 ? { ...c, environment: { ...c.environment, HOSTILE: '${file("/etc/passwd")}' } } : c,
      ),
    ]);
    const main = JSON.stringify(generateAwsTerraformConfig(awsInput(candidate))['main.tf.json']);
    expect(main).toContain('$${file(\\"/etc/passwd\\")}');
    expect(main).not.toContain('"${file(');
  });

  it('AC-1: generated module sources point at the module copies named by the catalog', () => {
    const main = generateAwsTerraformConfig(awsInput(awsCandidate()))['main.tf.json'] as {
      module: Record<string, { source: string }>;
    };
    expect(main.module.env?.source).toBe('./modules/aws-env-base');
    expect(main.module.task?.source).toBe('./modules/aws-ecs-env-task');
  });

  it('T-POL-02 (generator) refuses an external image on aws', () => {
    const candidate = mutate(awsCandidate(), 'task', 'containers', [
      {
        name: 'web',
        image: { $imageRef: 'nginx:1.27' },
        cpu: 256,
        memory: 512,
        port: 3000,
        environment: {},
        secrets: [],
        health: { kind: 'http', path: '/', interval: 5, timeout: 3, start_period: 20 },
        depends_on: [],
      },
    ]);
    expect(() => generateAwsTerraformConfig(awsInput(candidate))).toThrow(AwsGenerateError);
  });

  it('T-POL-02 (generator) refuses a public component without ingress CIDRs', () => {
    const candidate = mutate(awsCandidate(), 'env', 'ingress_cidrs', []);
    expect(() => generateAwsTerraformConfig(awsInput(candidate))).toThrow(/at least one ingress CIDR/);
  });

  it('T-POL-02 (generator) refuses 0.0.0.0/0 without allow_public_internet', () => {
    const candidate = mutate(awsCandidate(), 'env', 'ingress_cidrs', ['0.0.0.0/0']);
    expect(() => generateAwsTerraformConfig(awsInput(candidate))).toThrow(/allow_public_internet/);
  });

  it('refuses an image that is not in the configured ECR repository', () => {
    const images = { ...awsImages(), web: 'evil.example.com/x@sha256:' + '1'.repeat(64) };
    expect(() => generateAwsTerraformConfig(awsInput(awsCandidate(), { images }))).toThrow(/ECR repository/);
  });

  it('refuses an image given by tag only', () => {
    const images = { ...awsImages(), web: `${AWS_ECR}:latest` };
    expect(() => generateAwsTerraformConfig(awsInput(awsCandidate(), { images }))).toThrow(/sha256/);
  });

  it('refuses a resource type that aws may not create', () => {
    const candidate = awsCandidate();
    const [first] = candidate.ir.resources;
    if (first === undefined) throw new Error('fixture has no resources');
    candidate.ir.resources.push({ ...first, type: 'aws_s3_bucket' });
    expect(() => generateAwsTerraformConfig(awsInput(candidate))).toThrow(/may not create/);
  });

  it('refuses an SSM ARN that does not name this environment secret', () => {
    const ssmArns = Object.fromEntries(
      Object.entries(awsInput(awsCandidate()).ssmArns).map(([k, v]) => [
        k,
        v.replace(AWS_ENV, '0193f6a2-0000-7000-8000-0000000000ff'),
      ]),
    );
    expect(() => generateAwsTerraformConfig(awsInput(awsCandidate(), { ssmArns }))).toThrow(
      /does not name this environment/,
    );
  });

  it('refuses a state key for another environment', () => {
    expect(() =>
      generateAwsTerraformConfig(awsInput(awsCandidate(), { stateKey: 'envs/a/b/terraform.tfstate' })),
    ).toThrow(/state key/);
  });

  it('refuses a region other than ap-south-1', () => {
    const candidate = mutate(awsCandidate(), 'task', 'region', 'us-east-1');
    expect(() => generateAwsTerraformConfig(awsInput(candidate))).toThrow(/ap-south-1/);
  });
});
