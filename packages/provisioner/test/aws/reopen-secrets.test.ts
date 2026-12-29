import { PutParameterCommand } from '@aws-sdk/client-ssm';
import { describe, expect, it, beforeEach } from 'vitest';
import { ctxOf, resetAllMocks, stubSts } from './adapter-harness.js';
import { ssm } from './adapter-harness.js';
import {
  adapterFor,
  applyInput,
  makeFixture,
  okRun,
  prepareInput,
  stubApplyAws,
  stubBuilds,
  type Fixture,
} from './reopen-helpers.js';

/**
 * CF-084 reopen 7 (found by the lifecycle test): an `env:conn-*` secret (DATABASE_URL) is not materialized by the
 * worker; the adapter composes it from the Postgres container of the same task, exactly as the local adapter does,
 * with `localhost` as the host (containers of one Fargate task share the network namespace).
 */

let fx: Fixture;
beforeEach(async () => {
  resetAllMocks();
  stubSts();
  stubBuilds();
  stubApplyAws();
  fx = await makeFixture();
});

describe('CF-084 reopen 7: connection URL secrets on aws', () => {
  it('apply composes DATABASE_URL from the Postgres password and writes it to SSM', async () => {
    const adapter = adapterFor(fx, { run: okRun() });
    const prepared = await adapter.prepare(prepareInput(fx), ctxOf(fx.dataDir));
    // The worker materializes only the generated password; the connection URL is composed by the adapter.
    const values = { 'env:pg-db-password': 'pw-secret-value' };
    await adapter.apply(applyInput(prepared.configDigest, values), ctxOf(fx.dataDir));
    const written = ssm
      .commandCalls(PutParameterCommand)
      .map((c) => [c.args[0].input.Name, c.args[0].input.Value]);
    const url = written.find(([name]) => String(name).endsWith('/env/conn-api-DATABASE_URL'))?.[1];
    expect(url).toBe('postgresql://notes:pw-secret-value@localhost:5432/notes');
  });

  it('a missing Postgres password refuses the apply before any SSM write (TF_PLAN_FAILED, as local_docker)', async () => {
    const adapter = adapterFor(fx, { run: okRun() });
    const prepared = await adapter.prepare(prepareInput(fx), ctxOf(fx.dataDir));
    await expect(
      adapter.apply(applyInput(prepared.configDigest, {}), ctxOf(fx.dataDir)),
    ).rejects.toMatchObject({
      code: 'TF_PLAN_FAILED',
    });
    expect(ssm.commandCalls(PutParameterCommand)).toHaveLength(0);
  });
});
