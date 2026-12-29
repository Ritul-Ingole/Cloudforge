import { DescribeTasksCommand } from '@aws-sdk/client-ecs';
import { DescribeLogGroupsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { DeleteParametersCommand } from '@aws-sdk/client-ssm';
import { GetResourcesCommand } from '@aws-sdk/client-resource-groups-tagging-api';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { AdapterProcessCrash } from '../../src/index.js';
import { AWS_ACCOUNT, AWS_ENV } from './helpers.js';
import { ctxOf, ecs, resetAllMocks, ssm, stubSts, tagging, targetOf } from './adapter-harness.js';
import { cloudwatchLogs } from './reopen-logs.js';
import {
  adapterFor,
  applyInput,
  makeFixture,
  okRun,
  prepareInput,
  secretValues,
  stubApplyAws,
  stubBuilds,
  type Fixture,
  type RunStub,
} from './reopen-helpers.js';

/**
 * CF-084 reopen items 4 and 5.
 * 4. Destroy deletes the SSM parameters (they carry the env tag) before the absence check, and the check
 *    handles stopped ECS tasks and deleted log groups.
 * 5. Terraform output reaches the operation log; a killed apply is outcome unknown (AdapterProcessCrash).
 */

let fx: Fixture;
beforeEach(async () => {
  resetAllMocks();
  stubSts();
  stubBuilds();
  stubApplyAws();
  fx = await makeFixture();
});

/** Prepares and applies one environment with `applyRun` for apply-plan; returns the adapter and the config digest. */
async function applied(applyRun: RunStub) {
  const prepareAdapter = adapterFor(fx, { run: okRun() });
  const prepared = await prepareAdapter.prepare(prepareInput(fx), ctxOf(fx.dataDir));
  const applyAdapter = adapterFor(fx, { run: applyRun });
  return { applyAdapter, digest: prepared.configDigest };
}

function ok(): RunStub {
  return okRun();
}

describe('CF-084 reopen 4: destroy order, stopped tasks, deleted log groups', () => {
  it('the SSM parameters are deleted before the tag-based absence check runs', async () => {
    const { applyAdapter, digest } = await applied(ok());
    await applyAdapter.apply(applyInput(digest, secretValues()), ctxOf(fx.dataDir));
    const adapter = adapterFor(fx, { run: ok() });
    await adapter.planDestroy(
      { target: targetOf(), environmentId: AWS_ENV, lastAppliedCandidate: null },
      ctxOf(fx.dataDir),
    );
    const order: string[] = [];
    ssm.on(DeleteParametersCommand).callsFake(() => {
      order.push('delete');
      return Promise.resolve({});
    });
    tagging.on(GetResourcesCommand).callsFake(() => {
      order.push('tag');
      return Promise.resolve({ ResourceTagMappingList: [] });
    });
    await adapter.destroy(
      { target: targetOf(), artifact: null, lastAppliedCandidate: null },
      ctxOf(fx.dataDir),
    );
    expect(order.indexOf('delete')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('delete')).toBeLessThan(order.indexOf('tag'));
  });

  it('a stopped ECS task still listed by the tag API does not block the destroy', async () => {
    const { applyAdapter, digest } = await applied(ok());
    await applyAdapter.apply(applyInput(digest, secretValues()), ctxOf(fx.dataDir));
    const adapter = adapterFor(fx, { run: ok() });
    await adapter.planDestroy(
      { target: targetOf(), environmentId: AWS_ENV, lastAppliedCandidate: null },
      ctxOf(fx.dataDir),
    );
    const task = `arn:aws:ecs:ap-south-1:${AWS_ACCOUNT}:task/cloudforge-sandbox/0123456789abcdef`;
    tagging.on(GetResourcesCommand).resolves({ ResourceTagMappingList: [{ ResourceARN: task }] });
    ecs.on(DescribeTasksCommand).resolves({ tasks: [{ lastStatus: 'STOPPED' }] });
    await expect(
      adapter.destroy({ target: targetOf(), artifact: null, lastAppliedCandidate: null }, ctxOf(fx.dataDir)),
    ).resolves.toBeUndefined();
  });

  it('a deleted CloudWatch log group still listed by the tag API does not block the destroy', async () => {
    const { applyAdapter, digest } = await applied(ok());
    await applyAdapter.apply(applyInput(digest, secretValues()), ctxOf(fx.dataDir));
    const adapter = adapterFor(fx, { run: ok() });
    await adapter.planDestroy(
      { target: targetOf(), environmentId: AWS_ENV, lastAppliedCandidate: null },
      ctxOf(fx.dataDir),
    );
    const group = `arn:aws:logs:ap-south-1:${AWS_ACCOUNT}:log-group:/cloudforge/cf-notes-preview-2f1db5:*`;
    tagging.on(GetResourcesCommand).resolves({ ResourceTagMappingList: [{ ResourceARN: group }] });
    cloudwatchLogs.on(DescribeLogGroupsCommand).resolves({ logGroups: [] });
    await expect(
      adapter.destroy({ target: targetOf(), artifact: null, lastAppliedCandidate: null }, ctxOf(fx.dataDir)),
    ).resolves.toBeUndefined();
  });
});

describe('CF-084 reopen 5: Terraform output and killed applies', () => {
  it('a Terraform output line during apply reaches the operation log', async () => {
    const run: RunStub = okRun((cmd, opts) => {
      if (cmd === 'apply-plan') opts.onLine('Apply complete! Resources: 6 added.', 'stdout');
    });
    const { applyAdapter, digest } = await applied(run);
    const log = vi.fn(() => Promise.resolve());
    await applyAdapter.apply(applyInput(digest, secretValues()), { ...ctxOf(fx.dataDir), log });
    expect(log).toHaveBeenCalledWith('info', 'Apply complete! Resources: 6 added.');
  });

  it('an apply killed by a signal nobody asked for is outcome unknown (AdapterProcessCrash)', async () => {
    const killed: RunStub = okRun(() => undefined);
    const run: RunStub = async (cmd, opts) => {
      if (cmd !== 'apply-plan') return killed(cmd, opts);
      return {
        exitCode: -1,
        signal: 'SIGKILL',
        stdout: '',
        stderrTail: [],
        durationMs: 0,
        failure: null,
        interrupted: null,
      };
    };
    const { applyAdapter, digest } = await applied(run);
    await expect(
      applyAdapter.apply(applyInput(digest, secretValues()) as never, ctxOf(fx.dataDir)),
    ).rejects.toBeInstanceOf(AdapterProcessCrash);
  });
});
