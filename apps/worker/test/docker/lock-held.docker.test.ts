import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { layoutOf } from '@cloudforge/provisioner';
import { dockerRun, requirePython3, SHARED_DATA_DIR } from '@cloudforge/test-utils';
import { dockerEnvOrSkip, setupLocal } from './harness.js';
import type { Local } from './harness.js';

/**
 * FI-11 against real Terraform. A helper process (python3, fcntl.lockf) holds an exclusive OS lock on the
 * environment's state file. The destroy's plan waits out its 60 s lock timeout and fails with TF_LOCK_HELD. The
 * helper is released only after that failure was observed, so the release is driven by the event, not a timer.
 * The retried destroy then succeeds.
 */

const docker = await dockerEnvOrSkip();
const L: Local | null = docker === null ? null : await setupLocal('dk-lock', docker);

afterAll(async () => {
  await L?.close();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const HOLDER = [
  '-c',
  [
    'import fcntl, os, sys, time',
    'fd = os.open(sys.argv[1], os.O_RDWR)',
    'fcntl.lockf(fd, fcntl.LOCK_EX)',
    "print('locked', flush=True)",
    'while not os.path.exists(sys.argv[2]):',
    '    time.sleep(0.1)',
    'fcntl.lockf(fd, fcntl.LOCK_UN)',
  ].join('\n'),
];

/** Starts the holder and resolves once it reports that it holds the lock. */
function holdLock(stateFile: string, releaseFile: string): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [...HOLDER, stateFile, releaseFile], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
      if (out.includes('locked')) resolve(child);
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      reject(new Error(`lock holder exited early with ${String(code)}`));
    });
  });
}

describe.skipIf(L === null)('state lock held by another process (real Terraform, FI-11)', () => {
  it('T-NET-01 retries after TF_LOCK_HELD and succeeds once the lock is released', async () => {
    const local = L as Local;
    if (!(await requirePython3())) return;

    const p = await local.planned();
    const setup = await local.runUntil((await local.approve(p)).id, [
      'succeeded',
      'failed',
      'outcome_unknown',
    ]);
    expect(setup.status, `setup apply ended ${setup.status}: ${String(setup.failureCode)}`).toBe('succeeded');

    const state = layoutOf(SHARED_DATA_DIR, local.t.org.id, p.envId).stateFile;
    const release = path.join(tmpdir(), `cf-lock-release-${p.envId}`);
    rmSync(release, { force: true });
    const holder = await holdLock(state, release);
    try {
      const del = await local.t.developer.agent.call(
        'delete',
        local.r.orgPath(`/environments/${p.envId}`),
        {},
      );
      expect(del.status).toBe(202);
      const destroyId = (del.body as { operation: { id: string } }).operation.id;

      local.startWorker();
      let last = '';
      try {
        const deadline = Date.now() + 300_000;
        for (;;) {
          const op = await local.op(destroyId);
          last = JSON.stringify({ status: op.status, phase: op.phase, failureCode: op.failureCode });
          if (op.status === 'retry_wait' || op.failureCode === 'TF_LOCK_HELD') break;
          if (!['queued', 'running'].includes(op.status) || Date.now() > deadline) {
            throw new Error(`TF_LOCK_HELD was not observed; the destroy operation is ${last}`);
          }
          await sleep(200);
        }
      } finally {
        await local.stopWorkers();
      }
      writeFileSync(release, 'released\n');
      holder.kill('SIGTERM');
      // The retry waits for its backoff; make it due and dispatch it, as the scheduler would.
      await local.retryNow(destroyId);

      const done = await local.runUntil(destroyId, ['succeeded', 'failed']);
      expect(done.status).toBe('succeeded');
    } finally {
      if (existsSync(release)) rmSync(release, { force: true });
      holder.kill('SIGTERM');
    }
    const left = await dockerRun(docker?.dockerHost ?? null, [
      'ps',
      '-a',
      '-q',
      '--filter',
      `label=cloudforge.env=${p.envId}`,
    ]);
    expect(left.trim()).toBe('');
  });
});
