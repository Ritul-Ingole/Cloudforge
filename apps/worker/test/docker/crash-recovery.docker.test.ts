import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { dockerRun } from '@cloudforge/test-utils';
import { until } from '../helpers.js';
import { dockerEnvOrSkip, setupLocal } from './harness.js';
import type { Local } from './harness.js';

/**
 * FI-03 against real Terraform. While a saved apply runs, the test finds the Terraform child (a child of this
 * process, started as a process-group leader), and as soon as the first labelled container exists it SIGKILLs the
 * group. The operation must end `outcome_unknown`. Reconciliation then ends `failed` (partial) or `ready` (complete),
 * and the destroy that follows removes everything.
 *
 * If the apply finished before the kill, the scenario reruns with a fresh environment, up to three times. It fails
 * when no attempt is killed in time: it never passes without the kill.
 */

const run = promisify(execFile);
const docker = await dockerEnvOrSkip();
const L: Local | null = docker === null ? null : await setupLocal('dk-crash', docker);

afterAll(async () => {
  await L?.close();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The pid of the running `terraform apply` whose parent is this process, or null. */
async function applyChildPid(): Promise<number | null> {
  try {
    const { stdout } = await run('pgrep', ['-P', String(process.pid), '-f', ' apply -input=false']);
    const pid = Number(stdout.trim().split('\n')[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

async function labelledContainers(envId: string): Promise<number> {
  const out = await dockerRun(docker?.dockerHost ?? null, [
    'ps',
    '-a',
    '-q',
    '--filter',
    `label=cloudforge.env=${envId}`,
  ]);
  return out.split('\n').filter((l) => l.trim() !== '').length;
}

const RUNNING = ['queued', 'running', 'retry_wait'];

describe.skipIf(L === null)('local_docker crash during provision (real Terraform, FI-03)', () => {
  it('T-NET-01 kills the apply after the first container exists and reconciles to a decision-table outcome', async () => {
    const local = L as Local;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const p = await local.planned();
      const applyOp = await local.approve(p);
      local.startWorker();
      let killed = false;
      let statusAtKill = '';
      // QUEUE_AND_WORKER section 6: an outcome_unknown operation creates its reconcile operation by itself.
      const reconcileOf = () =>
        local.db.operation.findFirst({ where: { environmentId: p.envId, type: 'reconcile' } });
      let reconcileId = '';
      try {
        const deadline = Date.now() + 600_000;
        while (Date.now() < deadline) {
          const current = await local.op(applyOp.id);
          if (!RUNNING.includes(current.status)) break;
          const pid = await applyChildPid();
          if (pid !== null && (await labelledContainers(p.envId)) > 0) {
            // The apply must still be running at this instant; a finished apply is not a crash.
            statusAtKill = (await local.op(applyOp.id)).status;
            process.kill(-pid, 'SIGKILL');
            killed = true;
            break;
          }
          await sleep(100);
        }
        // The worker keeps running until the apply ends, then until its reconcile is terminal, so the queue and the
        // worker never stop between the two.
        await until(async () => !RUNNING.includes((await local.op(applyOp.id)).status), 600_000);
        if (killed) {
          await until(async () => (await reconcileOf()) !== null, 60_000);
          reconcileId = (await reconcileOf())?.id ?? '';
          await until(async () => !RUNNING.includes((await local.op(reconcileId)).status), 900_000);
        }
      } finally {
        await local.stopWorkers();
      }

      if (!killed) {
        // The apply finished first: this environment is fine and gets destroyed; try again with a new one.
        expect((await local.op(applyOp.id)).status).toBe('succeeded');
        await local.destroy(p.envId);
        continue;
      }

      expect(RUNNING, `the apply had already ended (${statusAtKill}) when it was killed`).toContain(
        statusAtKill,
      );
      const crashed = await local.op(applyOp.id);
      expect(crashed.status).toBe('outcome_unknown');

      const outcome = await local.op(reconcileId);
      expect(['succeeded', 'failed']).toContain(outcome.status);
      const env = await local.envOf(p.envId);
      expect(['ready', 'failed', 'needs_intervention']).toContain(env.status);

      expect((await local.destroy(p.envId)).status).toBe('succeeded');
      expect(await labelledContainers(p.envId)).toBe(0);
      return;
    }
    throw new Error('the apply finished before the kill in three attempts: the crash scenario did not run');
  });
});
