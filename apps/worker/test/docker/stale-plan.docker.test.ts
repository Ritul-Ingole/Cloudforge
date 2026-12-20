import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { layoutOf } from '@cloudforge/provisioner';
import { SHARED_DATA_DIR } from '@cloudforge/test-utils';
import { dockerEnvOrSkip, setupLocal } from './harness.js';
import type { Local } from './harness.js';

/* eslint-disable no-restricted-properties -- test: the scratch Terraform run inherits PATH from the test process */
/**
 * A saved plan that no longer matches the state. After the plan is prepared, a harmless `terraform_data` resource is
 * applied to the same state from a scratch configuration (outside CloudForge). The approved apply then refuses its
 * saved plan with TF_PLAN_STALE, the operation fails, and the plan ends `failed`: a new plan is needed.
 */

const run = promisify(execFile);
const docker = await dockerEnvOrSkip();
const L: Local | null = docker === null ? null : await setupLocal('dk-stale', docker);

afterAll(async () => {
  await L?.close();
});

/** The scratch configuration: the same local state file, one extra `terraform_data`. */
function scratchDir(stateFile: string): string {
  const dir = path.join(SHARED_DATA_DIR, `stale-scratch-${String(Date.now())}`);
  mkdirSync(path.join(dir, '.home'), { recursive: true, mode: 0o700 });
  writeFileSync(
    path.join(dir, 'main.tf.json'),
    JSON.stringify({
      terraform: { required_version: '~> 1.16.0', backend: { local: { path: stateFile } } },
      resource: { terraform_data: { extra: {} } },
    }),
    { mode: 0o600 },
  );
  return dir;
}

async function terraformIn(bin: string, dir: string, argv: string[]): Promise<void> {
  await run(bin, argv, {
    cwd: dir,
    env: {
      PATH: process.env['PATH'] ?? '/usr/bin:/bin',
      HOME: path.join(dir, '.home'),
      TF_IN_AUTOMATION: '1',
      TF_INPUT: '0',
      CHECKPOINT_DISABLE: '1',
    },
    maxBuffer: 8 * 1024 * 1024,
  });
}

describe.skipIf(L === null)('stale saved plan (real Terraform)', () => {
  it('T-NET-01 refuses a saved plan whose state changed, with TF_PLAN_STALE, and the plan ends failed', async () => {
    const local = L as Local;
    const bin = docker?.terraformBin ?? 'terraform';
    const p = await local.planned();

    const state = layoutOf(SHARED_DATA_DIR, local.t.org.id, p.envId).stateFile;
    mkdirSync(path.dirname(state), { recursive: true, mode: 0o700 });
    const dir = scratchDir(state);
    try {
      await terraformIn(bin, dir, ['init', '-input=false', '-no-color']);
      await terraformIn(bin, dir, ['apply', '-auto-approve', '-input=false', '-no-color']);

      const applyOp = await local.approve(p);
      const done = await local.runUntil(applyOp.id, ['succeeded', 'failed', 'outcome_unknown']);
      expect(done.status).toBe('failed');
      expect(done.failureCode).toBe('TF_PLAN_STALE');
      expect((await local.planOf(p.planId)).status).toBe('failed');

      // Remove the scratch resource so the state is empty again, then delete the environment.
      await terraformIn(bin, dir, ['destroy', '-auto-approve', '-input=false', '-no-color']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect((await local.destroy(p.envId)).status).toBe('succeeded');
  });
});
