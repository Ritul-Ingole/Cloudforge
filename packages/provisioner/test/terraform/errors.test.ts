import { rmSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { runTerraform, type TerraformCommand } from '../../src/index.js';
import { LOCAL_ENV, collectLines, makeFakeTerraform, type FakeTerraform } from './helpers.js';

const cleanups: FakeTerraform[] = [];
afterAll(() => {
  for (const f of cleanups) rmSync(f.dir, { recursive: true, force: true });
});

type Row = {
  name: string;
  cmd: TerraformCommand;
  operation?: 'apply' | 'destroy';
  /** The fake scenario key for the command. */
  key: 'init' | 'validate' | 'plan' | 'show' | 'apply' | 'providers';
  exitCode: number;
  stderr: string;
  expected: string | null;
};

const ROWS: Row[] = [
  {
    name: 'init failure maps to TF_INIT_FAILED',
    cmd: 'init',
    key: 'init',
    exitCode: 1,
    stderr: 'Error: Failed to query available provider packages',
    expected: 'TF_INIT_FAILED',
  },
  {
    name: 'a held state lock maps to TF_LOCK_HELD during init',
    cmd: 'init',
    key: 'init',
    exitCode: 1,
    stderr: 'Error acquiring the state lock',
    expected: 'TF_LOCK_HELD',
  },
  {
    name: 'a plan error maps to TF_PLAN_FAILED',
    cmd: 'plan',
    key: 'plan',
    exitCode: 1,
    stderr: 'Error: Invalid reference',
    expected: 'TF_PLAN_FAILED',
  },
  {
    name: 'a plan exit code 2 means changes and is success',
    cmd: 'plan',
    key: 'plan',
    exitCode: 2,
    stderr: '',
    expected: null,
  },
  {
    name: 'a plan exit code 0 means no changes and is success',
    cmd: 'plan',
    key: 'plan',
    exitCode: 0,
    stderr: '',
    expected: null,
  },
  {
    name: 'a held state lock maps to TF_LOCK_HELD during plan',
    cmd: 'plan',
    key: 'plan',
    exitCode: 1,
    stderr: 'Error acquiring the state lock',
    expected: 'TF_LOCK_HELD',
  },
  {
    name: 'a stale saved plan maps to TF_PLAN_STALE',
    cmd: 'apply-plan',
    key: 'apply',
    exitCode: 1,
    stderr: 'Error: Saved plan is stale',
    expected: 'TF_PLAN_STALE',
  },
  {
    name: 'an apply failure maps to TF_APPLY_FAILED',
    cmd: 'apply-plan',
    key: 'apply',
    exitCode: 1,
    stderr: 'Error: creating container',
    expected: 'TF_APPLY_FAILED',
  },
  {
    name: 'a destroy failure maps to TF_DESTROY_FAILED',
    cmd: 'apply-plan',
    operation: 'destroy',
    key: 'apply',
    exitCode: 1,
    stderr: 'Error: removing container',
    expected: 'TF_DESTROY_FAILED',
  },
  {
    name: 'a validate failure maps to TF_PLAN_FAILED',
    cmd: 'validate',
    key: 'validate',
    exitCode: 1,
    stderr: 'Error: Unsupported argument',
    expected: 'TF_PLAN_FAILED',
  },
  {
    name: 'a providers schema failure maps to TF_PLAN_FAILED',
    cmd: 'providers-schema',
    key: 'providers',
    exitCode: 1,
    stderr: '',
    expected: 'TF_PLAN_FAILED',
  },
];

describe('Terraform error mapping', () => {
  for (const row of ROWS) {
    it(`T-TF-05 ${row.name}`, async () => {
      const f = makeFakeTerraform(() => ({ [row.key]: { exitCode: row.exitCode, stderr: row.stderr } }));
      cleanups.push(f);
      const result = await runTerraform(row.cmd, {
        workdir: f.workdir,
        env: LOCAL_ENV,
        signal: new AbortController().signal,
        onLine: () => undefined,
        bin: f.bin,
        operation: row.operation ?? 'apply',
      });
      expect(result.failure).toBe(row.expected);
    });
  }

  it('T-TF-05 maps a run past its timeout to TF_TIMEOUT and an apply to uncertain-class TF_TIMEOUT', async () => {
    const f = makeFakeTerraform(() => ({ apply: { hang: true } }));
    cleanups.push(f);
    const { onLine } = collectLines();
    const result = await runTerraform('apply-plan', {
      workdir: f.workdir,
      env: LOCAL_ENV,
      signal: new AbortController().signal,
      onLine,
      bin: f.bin,
      timeoutMs: 250,
      graceMs: 150,
    });
    expect(result.failure).toBe('TF_TIMEOUT');
    expect(result.interrupted).toBe('timeout');
  });
});
