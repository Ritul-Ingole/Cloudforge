import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Least-privilege checks for the AWS bootstrap IAM templates (AWS_ARCHITECTURE section 5, CF-082). Each template is
 * rendered with sample values, the same way Terraform's templatefile() substitutes `${name}`, and the result must be
 * JSON. Each rule has a negative test that adds a violating statement to a copy of a valid document.
 *
 * @see docs/operations/AWS_ARCHITECTURE.md#5-iam-roles-and-least-privilege
 */

const ROOT = path.resolve(import.meta.dirname, '..');
const POLICY_DIR = path.join(ROOT, 'infra/bootstrap/aws/policies');
const IAM_FILE = path.join(ROOT, 'infra/bootstrap/aws/iam.tf');

const SAMPLE = {
  account_id: '123456789012',
  region: 'ap-south-1',
  cluster_arn: 'arn:aws:ecs:ap-south-1:123456789012:cluster/cloudforge-sandbox',
  execution_role_arn: 'arn:aws:iam::123456789012:role/cloudforge-ecs-execution',
  state_bucket_arn: 'arn:aws:s3:::cloudforge-state-123456789012-aps1',
  artifacts_bucket_arn: 'arn:aws:s3:::cloudforge-artifacts-123456789012-aps1',
  vpc_arn: 'arn:aws:ec2:ap-south-1:123456789012:vpc/vpc-0123456789abcdef0',
  codebuild_project_arn: 'arn:aws:codebuild:ap-south-1:123456789012:project/cloudforge-builder',
  ecr_repository_arn: 'arn:aws:ecr:ap-south-1:123456789012:repository/cloudforge-env',
  principals_json: '["arn:aws:iam::123456789012:role/owner-sso"]',
};

type Values = Record<string, string>;
type Statement = {
  Sid?: string;
  Effect: 'Allow' | 'Deny';
  Action?: string | string[];
  NotAction?: string | string[];
  Resource?: string | string[];
  Principal?: unknown;
  Condition?: Record<string, Record<string, unknown>>;
};
type Doc = { Version: string; Statement: Statement[] };

/** Renders a template the way Terraform's templatefile() does for plain `${name}` interpolation. */
function render(name: string, values: Values = SAMPLE): Doc {
  const text = readFileSync(path.join(POLICY_DIR, name), 'utf8');
  const rendered = text.replace(/\$\{([a-z_]+)\}/g, (_match, key: string) => {
    const value = values[key];
    if (value === undefined) throw new Error(`${name}: no value for \${${key}}`);
    return value;
  });
  return JSON.parse(rendered) as Doc;
}

const asList = (v: string | string[] | undefined): string[] =>
  v === undefined ? [] : Array.isArray(v) ? v : [v];

/** Describe-only EC2 actions, and the actions AWS_ARCHITECTURE section 5 lists as not scopable to a resource. */
const UNSCOPABLE = new Set([
  'ecs:DeregisterTaskDefinition',
  'ecs:DescribeTaskDefinition',
  'ecs:ListTasks',
  'ecs:DescribeTasks',
  'tag:GetResources',
  'ecr:GetAuthorizationToken',
]);
const isUnscopable = (action: string): boolean => UNSCOPABLE.has(action) || action.startsWith('ec2:Describe');

/** Each rule returns the violations it finds in one document. An empty list means the rule holds. */
const rules: { name: string; check: (doc: Doc) => string[] }[] = [
  {
    name: 'no allow with a wildcard action',
    check: (doc) =>
      doc.Statement.filter((s) => s.Effect === 'Allow').flatMap((s) =>
        asList(s.Action)
          .filter((a) => a === '*' || a.endsWith(':*'))
          .map((a) => `${s.Sid ?? '?'}: ${a}`),
      ),
  },
  {
    name: 'Resource "*" only for actions that cannot be scoped',
    check: (doc) =>
      doc.Statement.filter((s) => s.Effect === 'Allow' && asList(s.Resource).includes('*')).flatMap((s) =>
        asList(s.Action)
          .filter((a) => !isUnscopable(a))
          .map((a) => `${s.Sid ?? '?'}: ${a}`),
      ),
  },
  {
    name: 'iam:PassRole requires iam:PassedToService',
    check: (doc) =>
      doc.Statement.filter((s) => s.Effect === 'Allow' && asList(s.Action).includes('iam:PassRole'))
        .filter((s) => s.Condition?.['StringEquals']?.['iam:PassedToService'] === undefined)
        .map((s) => s.Sid ?? '?'),
  },
];

/** Rules for the provisioner policy only: the region fence and the tag conditions on created resources. */
const provisionerRules: { name: string; check: (doc: Doc) => string[] }[] = [
  {
    name: 'the region fence Deny is present',
    check: (doc) =>
      doc.Statement.some(
        (s) =>
          s.Effect === 'Deny' &&
          s.Condition?.['StringNotEquals']?.['aws:RequestedRegion'] === SAMPLE.region &&
          asList(s.NotAction).includes('iam:PassRole'),
      )
        ? []
        : ['RegionFence'],
  },
  {
    name: 'created security groups are tagged on create',
    check: (doc) =>
      doc.Statement.filter(
        (s) =>
          s.Effect === 'Allow' &&
          asList(s.Action).includes('ec2:CreateSecurityGroup') &&
          asList(s.Resource).some((r) => r.endsWith('security-group/*')),
      )
        .filter((s) => s.Condition?.['StringEquals']?.['aws:RequestTag/cloudforge.managed'] !== 'true')
        .map((s) => s.Sid ?? '?'),
  },
];

/** Trust policy rules: the service principals carry aws:SourceAccount. */
function trustViolations(doc: Doc, service: string): string[] {
  return doc.Statement.filter((s) => s.Effect === 'Allow' && JSON.stringify(s.Principal).includes(service))
    .filter((s) => s.Condition?.['StringEquals']?.['aws:SourceAccount'] !== SAMPLE.account_id)
    .map((s) => s.Sid ?? '?');
}

const POLICIES = ['provisioner.json.tftpl', 'ecs-execution.json.tftpl', 'codebuild.json.tftpl'];

describe('AWS bootstrap IAM templates (CF-082, AWS_ARCHITECTURE section 5)', () => {
  it.each(POLICIES)('%s renders to a valid document that passes every rule', (name) => {
    const doc = render(name);
    expect(doc.Version).toBe('2012-10-17');
    expect(doc.Statement.length).toBeGreaterThan(0);
    for (const rule of rules) expect(rule.check(doc), rule.name).toEqual([]);
  });

  it('the provisioner policy also has the region fence and tags created security groups', () => {
    const doc = render('provisioner.json.tftpl');
    for (const rule of provisionerRules) expect(rule.check(doc), rule.name).toEqual([]);
  });

  it('the trust policies name their service principals and carry aws:SourceAccount', () => {
    const ecs = render('ecs-execution.trust.json.tftpl');
    const build = render('codebuild.trust.json.tftpl');
    expect(trustViolations(ecs, 'ecs-tasks.amazonaws.com')).toEqual([]);
    expect(trustViolations(build, 'codebuild.amazonaws.com')).toEqual([]);
    expect(JSON.stringify(ecs)).toContain('ecs-tasks.amazonaws.com');
    expect(JSON.stringify(build)).toContain('codebuild.amazonaws.com');
  });

  it('the provisioner trust lets the worker principals assume it, with session tagging', () => {
    const doc = render('provisioner.trust.json.tftpl');
    const [statement] = doc.Statement;
    const principals: unknown = JSON.parse(SAMPLE.principals_json);
    expect(statement?.Principal).toEqual({ AWS: principals });
    expect(asList(statement?.Action)).toEqual(['sts:AssumeRole', 'sts:TagSession']);
  });

  it('the provisioner role lasts at most one hour', () => {
    const iam = readFileSync(IAM_FILE, 'utf8');
    expect(iam).toMatch(/resource "aws_iam_role" "provisioner"[\s\S]*?max_session_duration = 3600/);
  });

  // Negative tests: a copy of a valid document with one violation must be reported.
  const withoutCondition = (statement: Statement): Statement => {
    const copy: Statement = { ...statement };
    delete copy.Condition;
    return copy;
  };
  const withStatement = (doc: Doc, statement: Statement): Doc => ({
    ...doc,
    Statement: [...doc.Statement, statement],
  });

  it('a wildcard action is reported', () => {
    const bad = withStatement(render('provisioner.json.tftpl'), {
      Sid: 'Bad',
      Effect: 'Allow',
      Action: 'ec2:*',
      Resource: 'arn:aws:ec2:ap-south-1:123456789012:instance/*',
    });
    expect(rules[0]?.check(bad)).toEqual(['Bad: ec2:*']);
  });

  it('an unrestricted resource on a scopable action is reported', () => {
    const bad = withStatement(render('codebuild.json.tftpl'), {
      Sid: 'Bad',
      Effect: 'Allow',
      Action: 's3:DeleteBucket',
      Resource: '*',
    });
    expect(rules[1]?.check(bad)).toEqual(['Bad: s3:DeleteBucket']);
  });

  it('an unconditioned iam:PassRole is reported', () => {
    const bad = withStatement(render('ecs-execution.json.tftpl'), {
      Sid: 'Bad',
      Effect: 'Allow',
      Action: 'iam:PassRole',
      Resource: SAMPLE.execution_role_arn,
    });
    expect(rules[2]?.check(bad)).toEqual(['Bad']);
  });

  it('a provisioner policy without the region fence is reported', () => {
    const doc = render('provisioner.json.tftpl');
    const withoutFence: Doc = {
      ...doc,
      Statement: doc.Statement.filter((s) => s.Sid !== 'RegionFence'),
    };
    expect(provisionerRules[0]?.check(withoutFence)).toEqual(['RegionFence']);
  });

  it('a security group creation without the tag condition is reported', () => {
    const doc = render('provisioner.json.tftpl');
    const untagged: Doc = {
      ...doc,
      Statement: doc.Statement.map((s) => (s.Sid === 'SecurityGroupsCreate' ? withoutCondition(s) : s)),
    };
    expect(provisionerRules[1]?.check(untagged)).toEqual(['SecurityGroupsCreate']);
  });

  it('a trust policy without aws:SourceAccount is reported', () => {
    const doc = render('codebuild.trust.json.tftpl');
    const unconditioned: Doc = {
      ...doc,
      Statement: doc.Statement.map(withoutCondition),
    };
    expect(trustViolations(unconditioned, 'codebuild.amazonaws.com')).toEqual(['AssumeFromCodeBuild']);
  });

  it('a template with a placeholder that has no value fails to render', () => {
    expect(() =>
      render('provisioner.json.tftpl', { ...SAMPLE, region: undefined as unknown as string }),
    ).toThrow(/no value for/);
  });
});

/** CF-082 reopen: least-privilege corrections found in owner review. Each test fails before its change. */
describe('AWS bootstrap IAM corrections (CF-082 reopen)', () => {
  const region = SAMPLE.region;
  const accountId = SAMPLE.account_id;
  const sgArn = `arn:aws:ec2:${region}:${accountId}:security-group/*`;
  const ruleArn = `arn:aws:ec2:${region}:${accountId}:security-group-rule/*`;
  const taskDefArn = `arn:aws:ecs:${region}:${accountId}:task-definition/cf-*`;
  const logGroupsArn = `arn:aws:logs:${region}:${accountId}:log-group:*`;
  const managedTrue = { StringEquals: { 'aws:RequestTag/cloudforge.managed': 'true' } };

  it('1. CreateSecurityGroup: the VPC resource has its own statement without the request-tag condition', () => {
    const doc = render('provisioner.json.tftpl');
    const creates = doc.Statement.filter(
      (s) => s.Effect === 'Allow' && asList(s.Action).includes('ec2:CreateSecurityGroup'),
    );
    const vpcStatement = creates.find((s) => asList(s.Resource).includes(SAMPLE.vpc_arn));
    expect(vpcStatement, 'a statement for the VPC').toBeDefined();
    expect(vpcStatement?.Condition).toBeUndefined();
    const groupStatement = creates.find((s) => asList(s.Resource).includes(sgArn));
    expect(asList(groupStatement?.Resource)).toEqual([sgArn]);
    expect(groupStatement?.Condition).toEqual(managedTrue);
  });

  it('2. ecs:TagResource is allowed on task definitions only with the managed request tag', () => {
    const doc = render('provisioner.json.tftpl');
    const statement = doc.Statement.find(
      (s) =>
        s.Effect === 'Allow' &&
        asList(s.Action).includes('ecs:TagResource') &&
        asList(s.Resource).includes(taskDefArn),
    );
    expect(statement, 'a statement for task definitions').toBeDefined();
    expect(statement?.Condition).toEqual(managedTrue);
  });

  it('3. authorize rules: request tag on security-group-rule/*, resource tag on security-group/*, and CreateTags at creation', () => {
    const doc = render('provisioner.json.tftpl');
    const authorize = doc.Statement.filter(
      (s) =>
        s.Effect === 'Allow' &&
        asList(s.Action).some((a) => /^ec2:AuthorizeSecurityGroup(Ingress|Egress)$/.test(a)),
    );
    // Each Authorize statement names one kind of resource, never both.
    for (const s of authorize) expect(asList(s.Resource)).toHaveLength(1);
    const onRules = authorize.find((s) => asList(s.Resource).includes(ruleArn));
    expect(onRules?.Condition).toEqual(managedTrue);
    const onGroups = authorize.find((s) => asList(s.Resource).includes(sgArn));
    expect(onGroups?.Condition).toEqual({ StringEquals: { 'aws:ResourceTag/cloudforge.managed': 'true' } });
    expect(asList(onRules?.Action).sort()).toEqual([
      'ec2:AuthorizeSecurityGroupEgress',
      'ec2:AuthorizeSecurityGroupIngress',
    ]);
    const tagRules = doc.Statement.find(
      (s) =>
        s.Effect === 'Allow' &&
        asList(s.Action).includes('ec2:CreateTags') &&
        asList(s.Resource).includes(ruleArn),
    );
    expect(tagRules, 'CreateTags on security-group-rule/*').toBeDefined();
    expect(JSON.stringify(tagRules?.Condition)).toContain('ec2:CreateAction');
    expect(JSON.stringify(tagRules?.Condition)).toContain('AuthorizeSecurityGroupIngress');
    expect(JSON.stringify(tagRules?.Condition)).toContain('AuthorizeSecurityGroupEgress');
  });

  it('4. logs:DescribeLogGroups has its own statement on log-group:*', () => {
    const doc = render('provisioner.json.tftpl');
    const describe = doc.Statement.find(
      (s) => s.Effect === 'Allow' && asList(s.Action).includes('logs:DescribeLogGroups'),
    );
    expect(asList(describe?.Action)).toEqual(['logs:DescribeLogGroups']);
    expect(asList(describe?.Resource)).toEqual([logGroupsArn]);
    const groupStatement = doc.Statement.find((s) => asList(s.Action).includes('logs:CreateLogGroup'));
    expect(asList(groupStatement?.Action)).not.toContain('logs:DescribeLogGroups');
  });

  it('5. worker_principal_arns accepts only IAM role or user ARNs, so "*" is rejected', () => {
    const variables = readFileSync(path.join(ROOT, 'infra/bootstrap/aws/variables.tf'), 'utf8');
    const block = variables.slice(variables.indexOf('variable "worker_principal_arns"'));
    const pattern = /can\(regex\("([^"]+)", arn\)\)/.exec(block)?.[1];
    expect(pattern, 'a regex validation for each principal ARN').toBeDefined();
    const accepts = new RegExp(pattern ?? '');
    expect(accepts.test('*')).toBe(false);
    expect(accepts.test('arn:aws:iam::123456789012:role/owner-sso')).toBe(true);
    expect(accepts.test('arn:aws:iam::123456789012:user/ci-admin')).toBe(true);
    expect(accepts.test('arn:aws:sts::123456789012:assumed-role/x/y')).toBe(false);
  });

  it('6. ecs:RegisterTaskDefinition is allowed only on task-definition/cf-* with the managed request tag', () => {
    const doc = render('provisioner.json.tftpl');
    const registers = doc.Statement.filter(
      (s) => s.Effect === 'Allow' && asList(s.Action).includes('ecs:RegisterTaskDefinition'),
    );
    expect(registers, 'one statement that allows register').toHaveLength(1);
    const [register] = registers;
    expect(asList(register?.Resource)).toEqual([taskDefArn]);
    expect(register?.Condition).toEqual(managedTrue);
  });

  it('7. every create action for security groups, rules, task definitions and services has a managed request-tag statement', () => {
    const doc = render('provisioner.json.tftpl');
    // [action, resource ARN it creates]. Authorize on security-group/* is excluded: it is governed by the
    // resource tag of the group and is the documented limit recorded in AWS_ARCHITECTURE section 5.
    const createActions: [string, string][] = [
      ['ec2:CreateSecurityGroup', sgArn],
      ['ec2:AuthorizeSecurityGroupIngress', ruleArn],
      ['ec2:AuthorizeSecurityGroupEgress', ruleArn],
      ['ecs:RegisterTaskDefinition', taskDefArn],
      ['ecs:CreateService', `arn:aws:ecs:${region}:${accountId}:service/cloudforge-sandbox/cf-*`],
    ];
    const missing = createActions.filter(
      ([action, resource]) =>
        !doc.Statement.some(
          (s) =>
            s.Effect === 'Allow' &&
            asList(s.Action).includes(action) &&
            asList(s.Resource).includes(resource) &&
            JSON.stringify(s.Condition) === JSON.stringify(managedTrue),
        ),
    );
    expect(missing).toEqual([]);
  });

  it('5b. worker_principal_arns also requires at least one entry, so an empty list is rejected', () => {
    const variables = readFileSync(path.join(ROOT, 'infra/bootstrap/aws/variables.tf'), 'utf8');
    const block = variables.slice(
      variables.indexOf('variable "worker_principal_arns"'),
      variables.indexOf('variable "budget_email"'),
    );
    expect(block).toMatch(/length\(var\.worker_principal_arns\)\s*>=\s*1/);
    expect(block).toMatch(/alltrue\(\[for arn in var\.worker_principal_arns/);
  });
});
