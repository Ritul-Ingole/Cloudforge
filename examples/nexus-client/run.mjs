// Drives a full environment lifecycle with the SDK and an API key (INTEGRATION.md section 4).
// Reads CF_BASE_URL, CF_API_KEY, CF_ORG_ID, CF_PROJECT_ID and CF_SPEC_ID. Prints one line per step.
// Exits 1 on any unexpected state. It never prints the API key.
import { randomBytes } from 'node:crypto';
import { CloudForgeApiError, createCloudForgeClient } from '@cloudforge/sdk';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function need(name, value) {
  if (typeof value !== 'string' || value === '') {
    console.error(`missing environment variable ${name}`);
    process.exit(1);
  }
  return value;
}

/* eslint-disable no-restricted-properties -- CF-076: reads only the five documented variables (task section 5) */
const baseUrl = need('CF_BASE_URL', process.env.CF_BASE_URL);
const apiKey = need('CF_API_KEY', process.env.CF_API_KEY);
const orgId = need('CF_ORG_ID', process.env.CF_ORG_ID);
const projectId = need('CF_PROJECT_ID', process.env.CF_PROJECT_ID);
const specId = need('CF_SPEC_ID', process.env.CF_SPEC_ID);
/* eslint-enable no-restricted-properties */

const client = createCloudForgeClient({ baseUrl, apiKey });
const step = (n, text) => console.log(`step ${String(n)}: ${text}`);

function fail(text) {
  throw new Error(text);
}

async function until(label, timeoutMs, read) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) fail(`timed out waiting for ${label}`);
    await sleep(500);
  }
}

async function main() {
  // 1. create the environment on the spec's target
  const name = `nexus-demo-${randomBytes(2).toString('hex')}`;
  const env = await client.environments.create(orgId, {
    projectId,
    name,
    specId,
    ref: { type: 'branch', name: 'main' },
  });
  step(1, `created environment ${name} (${env.status})`);

  // 2. create a plan and wait for awaiting_approval
  const created = await client.plans.create(orgId, env.id, { prepare: true });
  const plan = await until('the plan to await approval', 120_000, async () => {
    const p = await client.plans.get(orgId, created.id);
    if (p.status === 'awaiting_approval') return p;
    if (['rejected', 'failed', 'superseded', 'expired', 'cancelled'].includes(p.status)) {
      fail(`plan ended as ${p.status}`);
    }
    return undefined;
  });
  step(2, `plan ${plan.id} is ${plan.status}`);

  // 3. approve with the plan's cost estimate (needs the plans:approve-local scope)
  const digest = plan.executionPlan?.executionPlanDigest;
  const cost = plan.cost.hourlyUsd;
  if (digest === undefined || cost === null) fail('the plan has no execution plan digest or cost estimate');
  const approved = await client.plans.approve(orgId, plan.id, {
    executionPlanDigest: digest,
    acknowledgedCostUsdPerHour: cost,
    applyImmediately: true,
  });
  if (approved.operation === null) fail('approval did not start an apply operation');
  step(3, `approved plan ${plan.id}, apply operation ${approved.operation.id}`);

  // 4. wait for the apply operation and print the endpoints
  const applied = await client.operations.waitForTerminal(orgId, approved.operation.id, {
    timeoutMs: 120_000,
    pollMs: 500,
  });
  if (applied.status !== 'succeeded') fail(`apply operation ended as ${applied.status}`);
  const ready = await client.environments.get(orgId, env.id);
  if (ready.status !== 'ready') fail(`environment is ${ready.status}, expected ready`);
  const endpoints = ready.endpoints.map((e) => `${e.component}=${e.url}`).join(' ');
  step(4, `environment ready, endpoints: ${endpoints === '' ? 'none' : endpoints}`);

  // 5. delete and wait for environment.deleted
  const removal = await client.environments.delete(orgId, env.id);
  if (removal.operation === null) fail('delete did not start an operation');
  let afterSeq = 0;
  await until('environment.deleted', 120_000, async () => {
    const page = await client.environments.events(orgId, env.id, afterSeq);
    if (page.items.some((e) => e.type === 'environment.deleted')) return true;
    if (page.nextAfterSeq !== null) afterSeq = page.nextAfterSeq;
    else if (page.items.length > 0) afterSeq = Math.max(...page.items.map((e) => e.sequence));
    return undefined;
  });
  const destroyed = await client.operations.waitForTerminal(orgId, removal.operation.id, {
    timeoutMs: 120_000,
    pollMs: 500,
  });
  if (destroyed.status !== 'succeeded') fail(`delete operation ended as ${destroyed.status}`);
  step(5, 'environment.deleted received');

  // 6. the final state must be deleted
  const gone = await client.environments.get(orgId, env.id);
  if (gone.status !== 'deleted') fail(`environment is ${gone.status}, expected deleted`);
  step(6, 'environment status is deleted');
}

try {
  await main();
} catch (err) {
  const detail =
    err instanceof CloudForgeApiError
      ? `${err.code} (HTTP ${String(err.status)}, request ${err.requestId}): ${err.message}`
      : err instanceof Error
        ? err.message
        : 'unknown error';
  console.error(`failed: ${detail}`);
  process.exitCode = 1;
}
