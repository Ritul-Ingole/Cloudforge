import { rmSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import type { SpanAttributes, Telemetry } from '@cloudforge/core';
import { createFakeClock, createLogger } from '@cloudforge/core';
import { BuildError } from '../../src/build/types.js';
import type { BuildExecutor, BuildRequest } from '../../src/build/types.js';
import { instrumentedBuild, runInstrumented } from '../../src/local-docker/adapter.js';
import type { AdapterContext, LocalDockerSettings } from '../../src/index.js';
import { LOCAL_ENV, makeFakeTerraform } from '../terraform/helpers.js';
import type { FakeTerraform } from '../terraform/helpers.js';

type Rec = { name: string; value: number; labels: Record<string, string> | undefined };

function recorder() {
  const records: Rec[] = [];
  const spans: { name: string; attrs: SpanAttributes; error: boolean; attributes: SpanAttributes }[] = [];
  const telemetry: Telemetry = {
    async withSpan(name, attrs, fn) {
      const entry = { name, attrs, error: false, attributes: {} as SpanAttributes };
      spans.push(entry);
      try {
        return await fn({
          setAttribute: (k, v) => {
            entry.attributes[k] = v;
          },
        });
      } catch (err) {
        entry.error = true;
        throw err;
      }
    },
    traceparent: () => null,
    record: (name, value, labels) => {
      records.push({ name, value, labels });
    },
  };
  return { telemetry, records, spans };
}

const settings = (telemetry: Telemetry): LocalDockerSettings => ({
  enabled: true,
  terraformBin: '/unused',
  dockerHost: null,
  home: '/tmp',
  path: '/usr/bin',
  dataDir: '/tmp',
  modulesDir: '/tmp',
  providerLockFile: '/tmp/lock',
  postgresBaseImage: 'x',
  logger: createLogger({ service: 'script', level: 'silent' }),
  telemetry,
});

const fakes: FakeTerraform[] = [];
afterAll(() => {
  for (const f of fakes) rmSync(f.dir, { recursive: true, force: true });
});

async function runTf(command: 'plan' | 'apply-plan', scenario: Record<string, unknown>) {
  const f = makeFakeTerraform(() => scenario);
  fakes.push(f);
  const { telemetry, records, spans } = recorder();
  const result = await runInstrumented(settings(telemetry), command, {
    workdir: f.workdir,
    env: LOCAL_ENV,
    signal: new AbortController().signal,
    onLine: () => undefined,
    bin: f.bin,
  });
  return { result, records, spans };
}

describe('Terraform and build instrumentation (CF-077)', () => {
  it('records a terraform.<command> span and the duration with exit class 0', async () => {
    const { records, spans } = await runTf('plan', { plan: {} });
    expect(spans.map((s) => s.name)).toEqual(['terraform.plan']);
    expect(spans[0]?.attributes['cf.exit']).toBe('0');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      name: 'cf_terraform_command_duration_seconds',
      labels: { command: 'plan', target: 'local_docker', exit: '0' },
    });
    expect(records[0]?.value).toBeGreaterThanOrEqual(0);
  });

  it('labels exit 2 and exit 1 apart', async () => {
    expect((await runTf('plan', { plan: { exitCode: 2 } })).records[0]?.labels?.['exit']).toBe('2');
    expect((await runTf('plan', { plan: { exitCode: 1 } })).records[0]?.labels?.['exit']).toBe('1');
  });

  const ctx = { clock: createFakeClock(new Date('2027-01-01T00:00:00Z')) } as unknown as AdapterContext;
  const req = { kind: 'container' } as unknown as BuildRequest;

  it('records a build span and outcome succeeded', async () => {
    const { telemetry, records, spans } = recorder();
    const executor = {
      build: () => Promise.resolve({ ref: 'r', digest: 'd', durationMs: 1, logBytes: 0 }),
    } as unknown as BuildExecutor;
    await instrumentedBuild(settings(telemetry), executor, req, ctx);
    expect(spans.map((s) => s.name)).toEqual(['build']);
    expect(records[0]).toMatchObject({
      name: 'cf_build_duration_seconds',
      labels: { target: 'local_docker', outcome: 'succeeded' },
    });
  });

  it('records outcome failed or cancelled and rethrows', async () => {
    for (const [code, outcome] of [
      ['BUILD_FAILED', 'failed'],
      ['CANCELLED', 'cancelled'],
    ] as const) {
      const { telemetry, records, spans } = recorder();
      const boom = new BuildError(code, 'x');
      const executor = { build: () => Promise.reject(boom) } as unknown as BuildExecutor;
      await expect(instrumentedBuild(settings(telemetry), executor, req, ctx)).rejects.toBe(boom);
      expect(records[0]?.labels?.['outcome']).toBe(outcome);
      expect(spans[0]?.error).toBe(true);
    }
  });
});
