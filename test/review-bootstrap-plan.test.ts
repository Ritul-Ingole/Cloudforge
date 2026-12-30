import { mkdtempSync, readFileSync, copyFileSync, existsSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checkDocument,
  main,
  mask,
  renderedDocuments,
  reviewPlan,
  reviewState,
  templateValues,
} from '../scripts/review-bootstrap-plan.mjs';

/**
 * CF-086: the bootstrap plan and state review. Every input is synthetic (account 123456789012). The real templates in
 * infra/bootstrap/aws/policies are used, so the rendered IAM documents are the ones the review checks.
 */

const ACCT = '123456789012';
const PRINCIPAL = `arn:aws:iam::${ACCT}:user/owner`;
const TEMPLATES = path.resolve(import.meta.dirname, '../infra/bootstrap/aws/policies');

/** Resource counts of AWS_ARCHITECTURE section 3 as the bootstrap root declares them (32 in total). */
const COUNTS: Record<string, number> = {
  aws_budgets_budget: 1,
  aws_cloudwatch_log_group: 1,
  aws_codebuild_project: 1,
  aws_ecr_repository: 1,
  aws_ecr_lifecycle_policy: 1,
  aws_ecs_cluster: 1,
  aws_ecs_cluster_capacity_providers: 1,
  aws_iam_role: 3,
  aws_iam_role_policy: 3,
  aws_vpc: 1,
  aws_subnet: 2,
  aws_internet_gateway: 1,
  aws_route_table: 1,
  aws_route_table_association: 2,
  aws_default_security_group: 1,
  aws_vpc_endpoint: 1,
  aws_s3_bucket: 2,
  aws_s3_bucket_versioning: 1,
  aws_s3_bucket_server_side_encryption_configuration: 2,
  aws_s3_bucket_public_access_block: 2,
  aws_s3_bucket_lifecycle_configuration: 2,
  aws_s3_bucket_policy: 1,
};

const rendered = () =>
  renderedDocuments(TEMPLATES, templateValues({ account: ACCT, suffix: 'aps1', principals: [PRINCIPAL] }));
const str = (doc: unknown) => JSON.stringify(doc);

/**
 * A test fixture of the TLS-only bucket rule in s3.tf. The script does not hold this rule: the state bucket policy is
 * checked against the real state after apply. This copy only tests that the bucket check accepts the rule's shape.
 */
const TLS_ONLY_BUCKET_POLICY = (account: string) => {
  const bucket = `arn:aws:s3:::cloudforge-state-${account}-aps1`;
  return {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'DenyInsecureTransport',
        Effect: 'Deny',
        Principal: '*',
        Action: 's3:*',
        Resource: [bucket, `${bucket}/*`],
        Condition: { Bool: { 'aws:SecureTransport': 'false' } },
      },
    ],
  };
};

type Change = { address: string; type: string; mode: string; change: Record<string, unknown> };

/** A first plan as Terraform reports it: 32 creates; the role policies and bucket policy are unknown. */
function freshPlan(): Record<string, unknown> {
  const docs = rendered();
  const trust = str(docs['provisioner.trust.json.tftpl']);
  const changes: Change[] = [];
  for (const [type, n] of Object.entries(COUNTS)) {
    for (let i = 0; i < n; i += 1) {
      const address = `${type}.n${String(i)}`;
      const change: Record<string, unknown> = {
        actions: ['create'],
        before: null,
        after: {},
        after_unknown: {},
      };
      if (type === 'aws_iam_role') {
        change.after = { assume_role_policy: trust };
      }
      if (type === 'aws_iam_role_policy' || type === 'aws_s3_bucket_policy') {
        change.after_unknown = { policy: true };
      }
      changes.push({ address, type, mode: 'managed', change });
    }
  }
  changes.push({
    address: 'data.aws_iam_policy_document.state_tls_only',
    type: 'aws_iam_policy_document',
    mode: 'data',
    change: { actions: ['read'], before: null, after: null, after_unknown: {} },
  });
  return {
    format_version: '1.2',
    variables: {
      account_id: { value: ACCT },
      worker_principal_arns: { value: [PRINCIPAL] },
      name_suffix: { value: 'aps1' },
    },
    resource_changes: changes,
  };
}

/** The value, or a test failure naming what is missing. */
function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`missing ${what}`);
  return value;
}

const changesOf = (plan: Record<string, unknown>) => plan.resource_changes as Change[];
const findRc = (plan: Record<string, unknown>, type: string): Change =>
  must(
    changesOf(plan).find((c) => c.type === type),
    type,
  );

function run(args: string[], input: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(args, input, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join(''), err: err.join('') };
}

describe('CF-086 plan mode: the expected first plan passes', () => {
  it('32 creates, the state data read deferred, unknown role policies checked on their rendering, the bucket policy after apply', () => {
    const result = reviewPlan(freshPlan(), { templatesDir: TEMPLATES });
    expect(result.findings).toEqual([]);
    expect(result.creates).toBe(32);
    expect(result.deferred).toEqual(
      expect.arrayContaining([
        'data.aws_iam_policy_document.state_tls_only',
        'aws_iam_role_policy.n0.policy: checked on the rendering',
        'aws_s3_bucket_policy.n0.policy: checked after apply only',
      ]),
    );
    expect(run([], JSON.stringify(freshPlan())).code).toBe(0);
  });

  it('--emit-policy writes the rendered provisioner policy as a one-item array, and only when the review passes', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cf-086-test-'));
    const file = path.join(dir, 'policy.json');
    expect(run(['--emit-policy', file], JSON.stringify(freshPlan())).code).toBe(0);
    const written = JSON.parse(readFileSync(file, 'utf8')) as string[];
    expect(written).toHaveLength(1);
    expect(JSON.parse(written[0] ?? '')).toMatchObject({ Version: '2012-10-17' });
    expect(written[0]).toContain(`arn:aws:ecs:ap-south-1:${ACCT}:cluster/cloudforge-sandbox`);
    expect(written[0]).toContain('vpc-0000000000000000');

    const failing = freshPlan();
    must(changesOf(failing)[0], 'first change').change.actions = ['update'];
    const other = path.join(dir, 'never.json');
    expect(run(['--emit-policy', other], JSON.stringify(failing)).code).toBe(1);
    expect(existsSync(other)).toBe(false);
  });
});

describe('CF-086 plan mode: unknowns', () => {
  it('an unknown trust policy fails (only the role policies and the bucket policy may be unknown)', () => {
    const plan = freshPlan();
    findRc(plan, 'aws_iam_role').change.after_unknown = { assume_role_policy: true };
    const result = reviewPlan(plan, { templatesDir: TEMPLATES });
    expect(result.findings.join('\n')).toContain('assume_role_policy is unknown in the plan');
  });

  it('an unknown role policy is checked on its rendering: a bad template fails the plan review', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cf-086-bad-'));
    for (const file of readdirSync(TEMPLATES)) copyFileSync(path.join(TEMPLATES, file), path.join(dir, file));
    const bad = readFileSync(path.join(dir, 'provisioner.json.tftpl'), 'utf8').replace(
      '"ec2:DescribeVpcs"',
      '"ec2:DescribeVpcs",\n        "iam:*"',
    );
    writeFileSync(path.join(dir, 'provisioner.json.tftpl'), bad);
    const result = reviewPlan(freshPlan(), { templatesDir: dir });
    expect(result.findings.join('\n')).toContain('rendered provisioner.json.tftpl: wildcard action iam:*');
  });

  it('a known role policy with a wildcard action fails at once', () => {
    const plan = freshPlan();
    findRc(plan, 'aws_iam_role_policy').change.after = {
      policy: str({
        Version: '2012-10-17',
        Statement: [
          { Effect: 'Allow', Action: 'ec2:*', Resource: `arn:aws:ec2:${REGION_TEXT}:${ACCT}:vpc/x` },
        ],
      }),
    };
    findRc(plan, 'aws_iam_role_policy').change.after_unknown = {};
    const result = reviewPlan(plan, { templatesDir: TEMPLATES });
    expect(result.findings.join('\n')).toContain('wildcard action ec2:*');
  });
});

const REGION_TEXT = 'ap-south-1';

describe('CF-086 plan mode: counts, actions and types', () => {
  it('an update in place fails, even when the counts are right', () => {
    const plan = freshPlan();
    findRc(plan, 'aws_vpc').change.actions = ['update'];
    expect(reviewPlan(plan, { templatesDir: TEMPLATES }).findings.join('\n')).toContain(
      'update (only create is expected)',
    );
  });

  it('a delete or a replace fails', () => {
    const plan = freshPlan();
    findRc(plan, 'aws_subnet').change.actions = ['delete', 'create'];
    expect(reviewPlan(plan, { templatesDir: TEMPLATES }).findings.join('\n')).toContain('delete/create');
  });

  it('31 creates fails the count', () => {
    const plan = freshPlan();
    changesOf(plan).splice(0, 1);
    expect(reviewPlan(plan, { templatesDir: TEMPLATES }).findings).toContain('expected 32 creates, found 31');
  });

  it('a resource type outside AWS_ARCHITECTURE section 3 fails', () => {
    const plan = freshPlan();
    changesOf(plan)[0] = {
      address: 'aws_instance.bastion',
      type: 'aws_instance',
      mode: 'managed',
      change: { actions: ['create'], after: {}, after_unknown: {} },
    };
    expect(reviewPlan(plan, { templatesDir: TEMPLATES }).findings.join('\n')).toContain(
      'type aws_instance is not in AWS_ARCHITECTURE section 3',
    );
  });

  it('a data source other than the state bucket document fails', () => {
    const plan = freshPlan();
    changesOf(plan).push({
      address: 'data.aws_caller_identity.me',
      type: 'aws_caller_identity',
      mode: 'data',
      change: { actions: ['read'], after: {}, after_unknown: {} },
    });
    expect(reviewPlan(plan, { templatesDir: TEMPLATES }).findings.join('\n')).toContain(
      'unexpected data source',
    );
  });
});

describe('CF-086 plan mode: policies', () => {
  it('a trust policy that allows every principal fails', () => {
    const plan = freshPlan();
    findRc(plan, 'aws_iam_role').change.after = {
      assume_role_policy: str({
        Version: '2012-10-17',
        Statement: [{ Effect: 'Allow', Principal: '*', Action: 'sts:AssumeRole' }],
      }),
    };
    expect(reviewPlan(plan, { templatesDir: TEMPLATES }).findings.join('\n')).toContain(
      'trust policy allows every principal',
    );
  });

  it('Resource "*" on an action outside the section 5 list fails', () => {
    const plan = freshPlan();
    findRc(plan, 'aws_iam_role_policy').change.after_unknown = {};
    findRc(plan, 'aws_iam_role_policy').change.after = {
      policy: str({
        Version: '2012-10-17',
        Statement: [{ Effect: 'Allow', Action: ['iam:CreateRole'], Resource: '*' }],
      }),
    };
    expect(reviewPlan(plan, { templatesDir: TEMPLATES }).findings.join('\n')).toContain(
      'iam:CreateRole on Resource "*"',
    );
  });

  it('a Deny that is neither the region fence nor the TLS rule fails', () => {
    const plan = freshPlan();
    findRc(plan, 'aws_iam_role_policy').change.after_unknown = {};
    findRc(plan, 'aws_iam_role_policy').change.after = {
      policy: str({
        Version: '2012-10-17',
        Statement: [{ Effect: 'Deny', Action: 'ec2:RunInstances', Resource: '*' }],
      }),
    };
    expect(reviewPlan(plan, { templatesDir: TEMPLATES }).findings.join('\n')).toContain(
      'Deny statement is not a documented shape',
    );
  });

  it('a TLS-only bucket deny passes the bucket check; a bucket deny that is not TLS-only fails', () => {
    expect(checkDocument(TLS_ONLY_BUCKET_POLICY(ACCT), 'bucket', 'fixture')).toEqual([]);
    const other = {
      Version: '2012-10-17',
      Statement: [
        {
          Sid: 'DenyInsecureTransport',
          Effect: 'Deny',
          Principal: '*',
          Action: 's3:*',
          Resource: [`arn:aws:s3:::cloudforge-state-${ACCT}-aps1`],
          Condition: { Bool: { 'aws:SecureTransport': 'true' } },
        },
      ],
    };
    expect(checkDocument(other, 'bucket', 'fixture').join('\n')).toContain(
      'Deny statement is not a documented shape',
    );
  });

  it('an Allow with NotResource fails', () => {
    const doc = {
      Version: '2012-10-17',
      Statement: [
        { Effect: 'Allow', Action: 'ec2:DescribeVpcs', NotResource: 'arn:aws:ec2:ap-south-1:*:vpc/*' },
      ],
    };
    expect(checkDocument(doc, 'role', 'fixture').join('\n')).toContain('Allow with NotResource');
  });
});

describe('CF-086 after-apply mode', () => {
  /** A state with the 32 resources and their real policy strings. */
  function stateFor(): Record<string, unknown> {
    const docs = rendered();
    const resources: Record<string, unknown>[] = [];
    for (const [type, n] of Object.entries(COUNTS)) {
      for (let i = 0; i < n; i += 1) {
        const values: Record<string, unknown> = {};
        if (type === 'aws_iam_role') values.assume_role_policy = str(docs['provisioner.trust.json.tftpl']);
        if (type === 'aws_iam_role_policy') values.policy = str(docs['provisioner.json.tftpl']);
        if (type === 'aws_s3_bucket_policy') values.policy = str(TLS_ONLY_BUCKET_POLICY(ACCT));
        resources.push({ address: `${type}.n${String(i)}`, mode: 'managed', type, values });
      }
    }
    resources.push({
      address: 'data.aws_iam_policy_document.state_tls_only',
      mode: 'data',
      type: 'aws_iam_policy_document',
      values: {},
    });
    return {
      format_version: '1.0',
      values: {
        outputs: { account_id: { value: ACCT } },
        root_module: { resources },
      },
    };
  }

  it('the real state passes with no unknowns', () => {
    const result = reviewState(stateFor());
    expect(result.findings).toEqual([]);
    expect(result.creates).toBe(32);
    expect(run(['--mode', 'after-apply'], JSON.stringify(stateFor())).code).toBe(0);
  });

  it('a state role policy with a wildcard action fails', () => {
    const state = stateFor() as {
      values: { root_module: { resources: { type: string; values: Record<string, string> }[] } };
    };
    const role = must(
      state.values.root_module.resources.find((r) => r.type === 'aws_iam_role_policy'),
      'role policy',
    );
    role.values.policy = str({
      Version: '2012-10-17',
      Statement: [{ Effect: 'Allow', Action: 's3:*', Resource: '*' }],
    });
    const result = reviewState(state);
    expect(result.findings.join('\n')).toContain('wildcard action s3:*');
  });

  it('a missing policy value fails: nothing is unknown in a state', () => {
    const state = stateFor() as {
      values: { root_module: { resources: { type: string; values: Record<string, unknown> }[] } };
    };
    const role = must(
      state.values.root_module.resources.find((r) => r.type === 'aws_iam_role_policy'),
      'role policy',
    );
    delete role.values.policy;
    expect(reviewState(state).findings.join('\n')).toContain('policy has no value');
  });

  it('a state with 31 managed resources fails the count', () => {
    const state = stateFor() as { values: { root_module: { resources: unknown[] } } };
    state.values.root_module.resources.splice(0, 1);
    expect(reviewState(state).findings).toContain('expected 32 resources in state, found 31');
  });

  it('--emit-policy is refused in after-apply mode', () => {
    expect(
      run(['--mode', 'after-apply', '--emit-policy', '/tmp/x.json'], JSON.stringify(stateFor())).code,
    ).toBe(2);
  });
});

describe('CF-086 exit codes and output', () => {
  it('a finding exits 1, and invalid input exits 2', () => {
    const plan = freshPlan();
    findRc(plan, 'aws_vpc').change.actions = ['update'];
    expect(run([], JSON.stringify(plan)).code).toBe(1);
    expect(run([], 'not json').code).toBe(2);
    expect(run([], JSON.stringify({ resource_changes: [] })).code).toBe(2);
    expect(run(['--mode', 'other'], JSON.stringify(freshPlan())).code).toBe(2);
  });

  it('a plan without the account variable is invalid input (exit 2)', () => {
    const plan = freshPlan();
    delete (plan.variables as Record<string, unknown>).account_id;
    expect(run([], JSON.stringify(plan)).code).toBe(2);
  });

  it('every 12-digit account number is masked: the output never shows the full number', () => {
    const plan = freshPlan();
    findRc(plan, 'aws_vpc').change.actions = ['update'];
    const out = run([], JSON.stringify(plan));
    expect(out.out + out.err).not.toContain(ACCT);
    expect(mask(`arn:aws:iam::${ACCT}:role/x`)).toBe('arn:aws:iam::************9012:role/x');
  });

  it('the passing output says so, and reports the deferred read', () => {
    const out = run([], JSON.stringify(freshPlan()));
    expect(out.out).toContain('REVIEW PASSED.');
    expect(out.out).toContain('deferred: data.aws_iam_policy_document.state_tls_only');
  });
});
