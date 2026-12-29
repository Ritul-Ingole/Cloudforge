import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import {
  allowedResourceTypes,
  evaluateExecutionPolicies,
  replaceAllowedTypes,
  supportsLabelsTypes,
} from '@cloudforge/compiler';
import type { ExecutionPolicyInput } from '@cloudforge/compiler';
import type { ExecutionChangeSummary, PolicyResult } from '@cloudforge/contracts';
import { describe, expect, it } from 'vitest';
import { parseTerraformPlanJson } from '../../src/index.js';
import { AWS_ENV, AWS_ORG, awsTargetConfig } from './helpers.js';

/**
 * Hand-written `terraform show -json` documents for aws plans (CF-083). Each file is parsed by the real plan
 * parser and checked by the real execution rules. The region of a plan is the constant of its `aws` provider.
 *
 * @see docs/specs/POLICY_AND_COST.md#6-execution-level-rules
 * @see docs/quality/TEST_CATALOG.md (T-POL-02)
 */

const FIXTURES = path.resolve(import.meta.dirname, '../../../compiler/test/policy/fixtures/aws-plans');
const LABELS = {
  'cloudforge.catalog': '2026.12.2',
  'cloudforge.env': AWS_ENV,
  'cloudforge.managed': 'true',
  'cloudforge.org': AWS_ORG,
};
const OK_REPORT = { conforming: true, unexpected: [], missing: [], incompatible: [] };

type PlanDoc = {
  configuration: {
    provider_config: Record<string, { expressions?: { region?: { constant_value?: string } } }>;
  };
};

function inputFor(file: string): ExecutionPolicyInput {
  const doc = JSON.parse(readFileSync(path.join(FIXTURES, file), 'utf8')) as unknown;
  const parsed = parseTerraformPlanJson(doc);
  const providers = (doc as PlanDoc).configuration.provider_config;
  const summary: ExecutionChangeSummary = {
    terraformVersion: parsed.terraformVersion,
    providerVersions: {},
    configDigest: 'a'.repeat(64),
    counts: { create: 0, update: 0, replace: 0, delete: 0, noop: 0 },
    changes: parsed.changes,
    imageDigests: {},
  };
  return {
    kind: 'aws',
    action: 'create',
    summary,
    conformance: OK_REPORT,
    ir: null,
    environmentId: AWS_ENV,
    targetConfig: awsTargetConfig(),
    specRegion: providers.aws?.expressions?.region?.constant_value ?? null,
    allowedResourceTypes: allowedResourceTypes('aws'),
    replaceAllowedTypes: replaceAllowedTypes('aws'),
    supportsLabelsTypes: supportsLabelsTypes('aws'),
    expectedLabels: LABELS,
    providerConfigKeys: Object.keys(providers),
  };
}

function denied(file: string): PolicyResult[] {
  return evaluateExecutionPolicies(inputFor(file)).filter((r) => r.outcome === 'deny');
}

describe('T-POL-02: aws plan fixtures are denied by the documented rule', () => {
  const cases: [string, string][] = [
    ['unexpected-resource.json', 'X-RESOURCE-TYPES'],
    ['foreign-provider.json', 'X-NO-DATA-OR-FOREIGN-PROVIDERS'],
    ['data-source.json', 'X-NO-DATA-OR-FOREIGN-PROVIDERS'],
    ['delete-in-create.json', 'X-NO-UNEXPECTED-DELETE'],
    ['public-ingress.json', 'X-INGRESS-CIDRS'],
    ['wrong-region.json', 'X-REGION'],
    ['untagged-security-group.json', 'X-LABELS-PRESENT'],
    ['untagged-rule.json', 'X-LABELS-PRESENT'],
    ['untagged-task-definition.json', 'X-LABELS-PRESENT'],
    ['untagged-service.json', 'X-LABELS-PRESENT'],
  ];

  it.each(cases)('%s is denied by %s', (file, ruleId) => {
    const results = denied(file);
    expect(results.map((r) => r.ruleId)).toContain(ruleId);
    expect(results.find((r) => r.ruleId === ruleId)?.message.length).toBeGreaterThan(0);
  });

  it('the untagged security group, rule, task definition and service each name their address', () => {
    expect(denied('untagged-security-group.json')[0]?.message).toContain(
      'module.env.aws_security_group.this',
    );
    expect(denied('untagged-rule.json')[0]?.message).toContain('aws_vpc_security_group_ingress_rule.public');
    expect(denied('untagged-task-definition.json')[0]?.message).toContain('aws_ecs_task_definition.this');
    expect(denied('untagged-service.json')[0]?.message).toContain('aws_ecs_service.this');
  });

  it('every fixture in the directory has a case above, so none is unused', () => {
    const listed = new Set(cases.map(([file]) => file));
    for (const file of readdirSync(FIXTURES)) {
      expect(listed.has(file), file).toBe(file !== 'pass.json');
    }
  });
});

describe('T-POL-02: a plan with every resource tagged passes all rules', () => {
  it('pass.json has no deny result', () => {
    expect(denied('pass.json')).toEqual([]);
  });

  it('pass.json creates a security group, rules, a log group, a task definition and a service with cloudforge.managed', () => {
    const { changes } = inputFor('pass.json').summary;
    const types = changes.map((c) => c.type).sort();
    expect(types).toEqual([
      'aws_cloudwatch_log_group',
      'aws_ecs_service',
      'aws_ecs_task_definition',
      'aws_security_group',
      'aws_vpc_security_group_egress_rule',
      'aws_vpc_security_group_ingress_rule',
    ]);
    for (const change of changes) expect(change.labels['cloudforge.managed'], change.address).toBe('true');
  });
});
