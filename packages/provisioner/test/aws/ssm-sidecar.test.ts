import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AddTagsToResourceCommand, DeleteParametersCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import { describe, expect, it } from 'vitest';
import { deleteSecrets, writeSecrets } from '../../src/aws/ssm.js';
import { readSidecar, sidecarLayout, writeSidecar } from '../../src/aws/sidecar.js';
import { ssm, resetAllMocks, ENV_ID } from './adapter-harness.js';
import { AWS_ACCOUNT } from './helpers.js';
import type { ApplySidecar } from '../../src/aws/sidecar.js';
import { SSMClient } from '@aws-sdk/client-ssm';

const sample = (over: Partial<ApplySidecar> = {}): ApplySidecar => ({
  kind: 'apply',
  environmentId: ENV_ID,
  configDigest: 'a'.repeat(64),
  planKey: 'tfplans/o/e/op.tfplan',
  planSha256: 'b'.repeat(64),
  planBytes: 10,
  images: [],
  secretKeys: ['env:DB_PASSWORD'],
  ...over,
});

describe('SSM secrets of an environment (CF-084 section 6.4)', () => {
  it('writes SecureString parameters, then adds the managed tag, and returns the parameter ARNs', async () => {
    resetAllMocks();
    ssm.on(PutParameterCommand).resolves({});
    ssm.on(AddTagsToResourceCommand).resolves({});
    const arns = await writeSecrets({
      ssm: new SSMClient({}),
      region: 'ap-south-1',
      accountId: AWS_ACCOUNT,
      environmentId: ENV_ID,
      values: { 'env:DB_PASSWORD': 'not-logged' },
      tags: { 'cloudforge.org': 'o' },
    });
    expect(arns).toEqual({
      'env:DB_PASSWORD': `arn:aws:ssm:ap-south-1:${AWS_ACCOUNT}:parameter/cloudforge/${ENV_ID}/env/DB_PASSWORD`,
    });
    const put = ssm.commandCalls(PutParameterCommand)[0]?.args[0].input;
    expect(put).toMatchObject({ Type: 'SecureString', Overwrite: true });
    const tags = ssm.commandCalls(AddTagsToResourceCommand)[0]?.args[0].input.Tags ?? [];
    expect(tags).toEqual(
      expect.arrayContaining([
        { Key: 'cloudforge.managed', Value: 'true' },
        { Key: 'cloudforge.org', Value: 'o' },
      ]),
    );
  });

  it('deletes the environment parameters in batches of at most ten names', async () => {
    resetAllMocks();
    ssm.on(DeleteParametersCommand).resolves({});
    const keys = Array.from({ length: 12 }, (_, i) => `env:K${String(i)}`);
    await deleteSecrets({ ssm: new SSMClient({}), environmentId: ENV_ID, secretKeys: keys });
    const calls = ssm.commandCalls(DeleteParametersCommand);
    expect(calls.map((c) => c.args[0].input.Names?.length ?? 0)).toEqual([10, 2]);
  });
});

describe('sidecar of an aws plan (owner rule 3)', () => {
  it('round-trips an apply sidecar and keeps it mode 0600', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cf-sidecar-'));
    const layout = sidecarLayout(dir, 'org', ENV_ID);
    await writeSidecar(layout.apply, sample());
    expect(await readSidecar(layout.apply, 'apply')).toEqual(sample());
    const mode = (await stat(layout.apply)).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(await readFile(layout.apply, 'utf8')).not.toContain('not-logged');
  });

  it('a missing sidecar is null, and a malformed one is TF_PLAN_STALE', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cf-sidecar-'));
    const layout = sidecarLayout(dir, 'org', ENV_ID);
    expect(await readSidecar(layout.apply, 'apply')).toBeNull();
    await writeSidecar(layout.apply, sample({ planSha256: 'not-a-digest' }));
    await expect(readSidecar(layout.apply, 'apply')).rejects.toMatchObject({ code: 'TF_PLAN_STALE' });
  });

  it('a sidecar of the other kind is refused', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cf-sidecar-'));
    const layout = sidecarLayout(dir, 'org', ENV_ID);
    await writeSidecar(layout.apply, sample());
    await expect(readSidecar(layout.apply, 'destroy')).rejects.toMatchObject({ code: 'TF_PLAN_STALE' });
  });
});
