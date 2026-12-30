#!/usr/bin/env node
/**
 * Read-only review of the CF-086 bootstrap root (AWS_ARCHITECTURE sections 3 and 5). It never calls AWS.
 *
 * Usage:
 *   terraform show -json <plan> | node scripts/review-bootstrap-plan.mjs [--emit-policy <file>]
 *   terraform show -json | node scripts/review-bootstrap-plan.mjs --mode after-apply
 *
 * `plan` mode (before apply): the plan must hold exactly 32 creates and no other change, except the deferred read of
 * the state_tls_only data source. Only the `policy` field of the IAM role policies and of the state bucket policy may be
 * unknown in the plan. The trust policies must be known. An unknown role policy is checked on its rendering: the
 * templates in infra/bootstrap/aws/policies are rendered with the fixed resource names and a placeholder VPC ID. The
 * state bucket policy is checked after apply only, in `after-apply` mode. With `--emit-policy <file>`, the rendered
 * provisioner policy is written as a one-item JSON array (the input of `aws iam simulate-custom-policy
 * --policy-input-list`), but only when the review passes.
 *
 * `after-apply` mode: the same checks on `terraform show -json` of the state. No unknown value is allowed.
 *
 * Exit codes: 0 passed, 1 findings, 2 invalid input or usage. Output masks every 12-digit number.
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REGION = 'ap-south-1';
export const PLACEHOLDER_VPC_ID = 'vpc-0000000000000000';
export const EXPECTED_CREATES = 32;
export const STATE_DATA_ADDRESS = 'data.aws_iam_policy_document.state_tls_only';

/** AWS_ARCHITECTURE section 3: the only resource types the bootstrap root may create. */
export const ALLOWED_TYPES = new Set([
  'aws_budgets_budget',
  'aws_cloudwatch_log_group',
  'aws_codebuild_project',
  'aws_ecr_repository',
  'aws_ecr_lifecycle_policy',
  'aws_ecs_cluster',
  'aws_ecs_cluster_capacity_providers',
  'aws_iam_role',
  'aws_iam_role_policy',
  'aws_vpc',
  'aws_subnet',
  'aws_internet_gateway',
  'aws_route_table',
  'aws_route_table_association',
  'aws_default_security_group',
  'aws_vpc_endpoint',
  'aws_s3_bucket',
  'aws_s3_bucket_versioning',
  'aws_s3_bucket_server_side_encryption_configuration',
  'aws_s3_bucket_public_access_block',
  'aws_s3_bucket_lifecycle_configuration',
  'aws_s3_bucket_policy',
]);

/**
 * AWS_ARCHITECTURE section 5: the actions that may be allowed on Resource "*". Anything else must name a resource.
 */
export const RESOURCE_STAR_ACTIONS = new Set([
  'ecs:DeregisterTaskDefinition',
  'ecs:DescribeTaskDefinition',
  'ecs:ListTasks',
  'ecs:DescribeTasks',
  'ec2:DescribeSecurityGroups',
  'ec2:DescribeSecurityGroupRules',
  'ec2:DescribeNetworkInterfaces',
  'ec2:DescribeSubnets',
  'ec2:DescribeVpcs',
  'logs:DescribeLogGroups',
  'tag:GetResources',
  'ecr:GetAuthorizationToken',
]);

/** Attributes that hold an IAM policy document, and which kind of document each one is. */
const DOCUMENT_FIELDS = {
  aws_iam_role: { assume_role_policy: 'trust' },
  aws_iam_role_policy: { policy: 'role' },
  aws_s3_bucket_policy: { policy: 'bucket' },
};

/** The only fields of a document that may be unknown in a plan: the rendered role policies and the bucket policy. */
const UNKNOWN_OK = new Set(['aws_iam_role_policy.policy', 'aws_s3_bucket_policy.policy']);

export class InputError extends Error {}

const asList = (value) => (value === undefined ? [] : Array.isArray(value) ? value : [value]);
const sameSet = (a, b) => {
  const x = [...a].sort();
  const y = [...b].sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

/** The 12-digit number and its last four digits only, as `************4242` (an example, not an account). */
export function mask(text) {
  return String(text).replace(/\b(\d{8})(\d{4})\b/g, (_m, _head, tail) => `************${tail}`);
}

/** Renders one template: `${name}` is replaced by its value. A missing value or a `%{` directive is an error. */
export function renderTemplate(text, values) {
  if (text.includes('%{'))
    throw new InputError('template uses a directive, which the review does not render');
  return text.replace(/\$\{([a-z_]+)\}/g, (_m, name) => {
    if (!(name in values)) throw new InputError(`template variable ${name} has no value`);
    return values[name];
  });
}

/** Values for the templates: fixed resource names, the account, the region and a placeholder VPC ID. */
export function templateValues({ account, suffix, principals }) {
  return {
    account_id: account,
    region: REGION,
    cluster_arn: `arn:aws:ecs:${REGION}:${account}:cluster/cloudforge-sandbox`,
    execution_role_arn: `arn:aws:iam::${account}:role/cloudforge-ecs-execution`,
    state_bucket_arn: `arn:aws:s3:::cloudforge-state-${account}-${suffix}`,
    artifacts_bucket_arn: `arn:aws:s3:::cloudforge-artifacts-${account}-${suffix}`,
    vpc_arn: `arn:aws:ec2:${REGION}:${account}:vpc/${PLACEHOLDER_VPC_ID}`,
    codebuild_project_arn: `arn:aws:codebuild:${REGION}:${account}:project/cloudforge-builder`,
    ecr_repository_arn: `arn:aws:ecr:${REGION}:${account}:repository/cloudforge-env`,
    principals_json: JSON.stringify(principals),
  };
}

/** Renders every template in the policies folder: `{ 'provisioner.json.tftpl': text, ... }`, parsed as JSON. */
export function renderedDocuments(templatesDir, values) {
  const out = {};
  for (const file of readdirSync(templatesDir)
    .filter((f) => f.endsWith('.tftpl'))
    .sort()) {
    const text = readFileSync(path.join(templatesDir, file), 'utf8');
    try {
      out[file] = JSON.parse(renderTemplate(text, values));
    } catch (err) {
      if (err instanceof InputError) throw err;
      throw new InputError(`${file} does not render to valid JSON`);
    }
  }
  return out;
}

function isRegionFence(st, region) {
  return (
    st.Effect === 'Deny' &&
    st.Action === undefined &&
    sameSet(asList(st.NotAction), ['iam:PassRole', 'sts:*']) &&
    sameSet(asList(st.Resource), ['*']) &&
    JSON.stringify(st.Condition ?? null) ===
      JSON.stringify({ StringNotEquals: { 'aws:RequestedRegion': region } })
  );
}

function isTlsDeny(st) {
  const principalAny =
    st.Principal === '*' || (st.Principal?.AWS !== undefined && asList(st.Principal.AWS).includes('*'));
  return (
    st.Effect === 'Deny' &&
    principalAny &&
    sameSet(asList(st.Action), ['s3:*']) &&
    JSON.stringify(st.Condition ?? null) === JSON.stringify({ Bool: { 'aws:SecureTransport': 'false' } })
  );
}

/**
 * The IAM checks of one policy document. `kind` is `role` (a role's permissions), `trust` (who may assume the role)
 * or `bucket` (the state bucket policy). Returns the findings, in words.
 */
export function checkDocument(doc, kind, label, region = REGION) {
  const findings = [];
  if (doc === null || typeof doc !== 'object' || doc.Statement === undefined) {
    return [`${label}: not a policy document`];
  }
  for (const st of asList(doc.Statement)) {
    if (st.Effect === 'Allow') {
      if (st.NotAction !== undefined) findings.push(`${label}: Allow with NotAction`);
      if (st.NotResource !== undefined) findings.push(`${label}: Allow with NotResource`);
      for (const action of asList(st.Action)) {
        if (String(action).includes('*')) findings.push(`${label}: wildcard action ${action}`);
      }
      if (kind === 'trust') {
        const principal = st.Principal;
        const anyPrincipal =
          principal === '*' || (principal?.AWS !== undefined && asList(principal.AWS).includes('*'));
        if (anyPrincipal) findings.push(`${label}: trust policy allows every principal`);
      } else if (asList(st.Resource).includes('*')) {
        for (const action of asList(st.Action)) {
          if (!RESOURCE_STAR_ACTIONS.has(action)) findings.push(`${label}: ${action} on Resource "*"`);
        }
      }
    } else if (st.Effect === 'Deny') {
      const fence = kind === 'role' && isRegionFence(st, region);
      const tls = kind === 'bucket' && isTlsDeny(st);
      if (!fence && !tls) findings.push(`${label}: Deny statement is not a documented shape`);
    } else {
      findings.push(`${label}: unknown Effect ${String(st.Effect)}`);
    }
  }
  return findings;
}

/** The rendered templates, checked. Returns { findings, provisionerPolicy }. */
function checkRendered(templatesDir, values) {
  const findings = [];
  const docs = renderedDocuments(templatesDir, values);
  const kindOf = (file) => (file.endsWith('.trust.json.tftpl') ? 'trust' : 'role');
  for (const [file, doc] of Object.entries(docs)) {
    findings.push(...checkDocument(doc, kindOf(file), `rendered ${file}`));
  }
  return { findings, provisionerPolicy: JSON.stringify(docs['provisioner.json.tftpl']) };
}

/** Plan mode. `plan` is the parsed output of `terraform show -json <plan file>`. */
export function reviewPlan(plan, { templatesDir }) {
  if (plan === null || typeof plan !== 'object' || plan.format_version === undefined) {
    throw new InputError('input is not a terraform show -json plan (no format_version)');
  }
  if (!Array.isArray(plan.resource_changes)) throw new InputError('plan has no resource_changes list');
  const account = plan.variables?.account_id?.value;
  if (typeof account !== 'string' || !/^\d{12}$/.test(account))
    throw new InputError('plan has no account_id variable');
  const principals = plan.variables?.worker_principal_arns?.value;
  if (!Array.isArray(principals) || principals.length === 0) {
    throw new InputError('plan has no worker_principal_arns variable');
  }
  const suffix = plan.variables?.name_suffix?.value ?? 'aps1';

  const findings = [];
  const deferred = [];
  const types = {};
  let creates = 0;
  for (const rc of plan.resource_changes) {
    const actions = rc.change?.actions ?? [];
    if (rc.mode === 'data') {
      if (rc.address === STATE_DATA_ADDRESS && actions.length === 1 && actions[0] === 'read') {
        deferred.push(rc.address);
      } else {
        findings.push(`${rc.address}: unexpected data source (${actions.join('/')})`);
      }
      continue;
    }
    if (!ALLOWED_TYPES.has(rc.type))
      findings.push(`${rc.address}: type ${rc.type} is not in AWS_ARCHITECTURE section 3`);
    if (!(actions.length === 1 && actions[0] === 'create')) {
      findings.push(`${rc.address}: ${actions.join('/') || 'no action'} (only create is expected)`);
    } else {
      creates += 1;
      types[rc.type] = (types[rc.type] ?? 0) + 1;
    }
    const after = rc.change?.after ?? {};
    const unknown = rc.change?.after_unknown ?? {};
    for (const [field, kind] of Object.entries(DOCUMENT_FIELDS[rc.type] ?? {})) {
      const key = `${rc.type}.${field}`;
      if (unknown[field] === true) {
        if (!UNKNOWN_OK.has(key)) findings.push(`${rc.address}.${field} is unknown in the plan`);
        else if (kind === 'bucket') deferred.push(`${rc.address}.${field}: checked after apply only`);
        else deferred.push(`${rc.address}.${field}: checked on the rendering`);
        continue;
      }
      if (typeof after[field] !== 'string') {
        findings.push(`${rc.address}.${field} has no value`);
        continue;
      }
      let doc;
      try {
        doc = JSON.parse(after[field]);
      } catch {
        findings.push(`${rc.address}.${field} is not JSON`);
        continue;
      }
      findings.push(...checkDocument(doc, kind, rc.address));
    }
  }
  if (creates !== EXPECTED_CREATES) findings.push(`expected ${EXPECTED_CREATES} creates, found ${creates}`);

  const values = templateValues({ account, suffix, principals });
  const rendered = checkRendered(templatesDir, values);
  findings.push(...rendered.findings);
  return {
    mode: 'plan',
    account,
    creates,
    types,
    deferred,
    findings,
    provisionerPolicy: rendered.provisionerPolicy,
  };
}

/** After-apply mode. `state` is the parsed output of `terraform show -json` with no plan file. */
export function reviewState(state) {
  if (state === null || typeof state !== 'object' || state.format_version === undefined) {
    throw new InputError('input is not a terraform show -json state (no format_version)');
  }
  const account = state.values?.outputs?.account_id?.value;
  if (typeof account !== 'string' || !/^\d{12}$/.test(account))
    throw new InputError('state has no account_id output');
  const root = state.values?.root_module ?? {};
  if (asList(root.child_modules).length > 0) {
    throw new InputError('state has child modules; the bootstrap root has none');
  }
  const resources = asList(root.resources);
  const findings = [];
  const types = {};
  let creates = 0;
  for (const r of resources) {
    if (r.mode === 'data') {
      if (r.address !== STATE_DATA_ADDRESS) findings.push(`${r.address}: unexpected data source in state`);
      continue;
    }
    creates += 1;
    if (!ALLOWED_TYPES.has(r.type))
      findings.push(`${r.address}: type ${r.type} is not in AWS_ARCHITECTURE section 3`);
    types[r.type] = (types[r.type] ?? 0) + 1;
    for (const [field, kind] of Object.entries(DOCUMENT_FIELDS[r.type] ?? {})) {
      if (typeof r.values?.[field] !== 'string') {
        findings.push(`${r.address}.${field} has no value`);
        continue;
      }
      let doc;
      try {
        doc = JSON.parse(r.values[field]);
      } catch {
        findings.push(`${r.address}.${field} is not JSON`);
        continue;
      }
      findings.push(...checkDocument(doc, kind, r.address));
    }
  }
  if (creates !== EXPECTED_CREATES)
    findings.push(`expected ${EXPECTED_CREATES} resources in state, found ${creates}`);
  return { mode: 'after-apply', account, creates, types, deferred: [], findings, provisionerPolicy: null };
}

/** The text report. Every 12-digit number is masked. */
export function formatResult(result) {
  const lines = [`Mode ${result.mode}: ${String(result.creates)} managed resource(s).`];
  for (const [type, count] of Object.entries(result.types).sort()) lines.push(`  ${type}: ${String(count)}`);
  for (const d of result.deferred) lines.push(`  deferred: ${d}`);
  if (result.findings.length === 0) lines.push('REVIEW PASSED.');
  else {
    lines.push(`REVIEW FAILED: ${String(result.findings.length)} finding(s).`);
    for (const f of result.findings) lines.push(`  - ${f}`);
  }
  return mask(lines.join('\n'));
}

function parseArgs(argv) {
  const out = { mode: 'plan', emitPolicy: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--mode') out.mode = argv[++i];
    else if (argv[i] === '--emit-policy') out.emitPolicy = argv[++i];
    else throw new InputError(`unknown argument ${argv[i]}`);
  }
  if (out.mode !== 'plan' && out.mode !== 'after-apply')
    throw new InputError('--mode is plan or after-apply');
  if (out.mode === 'after-apply' && out.emitPolicy !== null)
    throw new InputError('--emit-policy is for plan mode');
  return out;
}

const DEFAULT_TEMPLATES = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'infra',
  'bootstrap',
  'aws',
  'policies',
);

export function main(
  argv,
  stdin,
  io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) },
) {
  let args;
  let parsed;
  try {
    args = parseArgs(argv);
    parsed = JSON.parse(stdin);
  } catch (err) {
    io.err(`${mask(err instanceof Error ? err.message : 'invalid input')}\n`);
    return 2;
  }
  try {
    const opts = { templatesDir: DEFAULT_TEMPLATES };
    const result = args.mode === 'plan' ? reviewPlan(parsed, opts) : reviewState(parsed);
    io.out(`${formatResult(result)}\n`);
    if (result.findings.length > 0) return 1;
    if (args.emitPolicy !== null) {
      // The simulations need the rendered policy before the role exists, so it is written only when the review passes.
      writeFileSync(args.emitPolicy, `${JSON.stringify([result.provisionerPolicy])}\n`, { mode: 0o600 });
      io.out(`Rendered provisioner policy written to the path given (outside the repository).\n`);
    }
    return 0;
  } catch (err) {
    io.err(`${mask(err instanceof Error ? err.message : 'review failed')}\n`);
    return 2;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2), readFileSync(0, 'utf8'));
}
