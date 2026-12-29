import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { awsCandidate, awsInput } from './helpers.js';
import { generateAwsTerraformConfig } from '../../src/index.js';

/**
 * CF-083: every security group, security group rule, ECS task definition and ECS service carries
 * `cloudforge.managed = "true"` when it is created. The bootstrap IAM policy (CF-082) allows creation only with
 * that request tag, so this test must hold for the permissions to work.
 *
 * @see docs/operations/AWS_ARCHITECTURE.md#5-iam-roles-and-least-privilege
 */

const ROOT = path.resolve(import.meta.dirname, '../../../..');
const ENV_BASE = path.join(ROOT, 'infra/modules/aws/env-base/main.tf');
const ECS_TASK = path.join(ROOT, 'infra/modules/aws/ecs-env-task/main.tf');
const POLICY = path.join(ROOT, 'infra/bootstrap/aws/policies/provisioner.json.tftpl');

/** The HCL block of each resource in a file, keyed by `type.name`. */
function resourceBlocks(file: string): Map<string, string> {
  const text = readFileSync(file, 'utf8');
  const blocks = new Map<string, string>();
  const header = /^resource "([a-z0-9_]+)" "([a-z_]+)" \{$/gm;
  const starts = [...text.matchAll(header)];
  starts.forEach((match, index) => {
    const [, type = '', name = ''] = match;
    const start = match.index;
    const end = starts[index + 1]?.index ?? text.length;
    blocks.set(`${type}.${name}`, text.slice(start, end));
  });
  return blocks;
}

/** Resources that carry the tag, and the file that declares each one. */
const TAGGED: [string, string][] = [
  ['aws_security_group.this', ENV_BASE],
  ['aws_vpc_security_group_ingress_rule.public', ENV_BASE],
  ['aws_vpc_security_group_egress_rule.all', ENV_BASE],
  ['aws_cloudwatch_log_group.this', ENV_BASE],
  ['aws_ecs_task_definition.this', ECS_TASK],
  ['aws_ecs_service.this', ECS_TASK],
];

describe('CF-083: cloudforge.managed is set at creation on security groups, rules, task definitions and services', () => {
  it.each(TAGGED)('%s is declared with the managed tag map', (address, file) => {
    const block = resourceBlocks(file).get(address);
    expect(block, address).toBeDefined();
    // The ingress rule adds its component tag on top of the managed tags; every other resource uses them unchanged.
    const managed =
      address === 'aws_vpc_security_group_ingress_rule.public'
        ? /^\s*tags\s*=\s*merge\(local\.managed_tags, \{ "cloudforge\.component" = each\.value\[0\] \}\)$/m
        : /^\s*tags\s*=\s*local\.managed_tags$/m;
    expect(block).toMatch(managed);
  });

  it('the managed tag map forces cloudforge.managed to "true" and the variables refuse any other value', () => {
    for (const file of [ENV_BASE, ECS_TASK]) {
      expect(readFileSync(file, 'utf8')).toMatch(
        /managed_tags = merge\(var\.tags, \{ "cloudforge\.managed" = "true" \}\)/,
      );
    }
    for (const dir of ['env-base', 'ecs-env-task']) {
      const variables = readFileSync(path.join(ROOT, 'infra/modules/aws', dir, 'variables.tf'), 'utf8');
      expect(variables, dir).toContain('cloudforge.managed must be');
    }
  });

  it('the generated provider sets the managed default tag, and both module calls pass it', () => {
    const files = generateAwsTerraformConfig(awsInput(awsCandidate()));
    const provider = files['providers.tf.json'] as {
      provider: { aws: { default_tags: { tags: Record<string, string> } } };
    };
    expect(provider.provider.aws.default_tags.tags['cloudforge.managed']).toBe('true');
    const modules = (files['main.tf.json'] as { module: Record<string, { tags: Record<string, string> }> })
      .module;
    expect(modules.env?.tags['cloudforge.managed']).toBe('true');
    expect(modules.task?.tags['cloudforge.managed']).toBe('true');
  });

  it('the bootstrap policy requires the same request tag for each create action (CF-082 template)', () => {
    const policy = readFileSync(POLICY, 'utf8');
    const key = '"aws:RequestTag/cloudforge.managed": "true"';
    expect(policy.split(key).length - 1).toBeGreaterThanOrEqual(4);
    expect(policy).toContain('"ecs:RegisterTaskDefinition"');
    expect(policy).toContain('"ec2:CreateSecurityGroup"');
    expect(policy).toContain('"ec2:AuthorizeSecurityGroupIngress"');
    expect(policy).toContain('"ecs:CreateService"');
  });
});
