import { rmSync } from 'node:fs';
import path from 'node:path';
import { createLogger } from '@cloudforge/core';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverHost } from '../../src/local-docker/observe.js';
import type { LocalDockerSettings } from '../../src/index.js';
import { makeFakeDocker, PG_BASE, type FakeDocker } from '../build/helpers.js';
import { tempDataDir } from '../helpers.js';

/**
 * Discovery asks the daemon for every CloudForge-managed object. A filter without its `label=` prefix is not a valid
 * Docker filter, so the real daemon refuses it. This is the regression test for that CF-065 defect (found by CF-066).
 */

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

describe('discovery filter (regression: CF-065 defect found by CF-066)', () => {
  it('T-NET-01 the managed-object filter carries the label= prefix on both container and network listings', async () => {
    const dataDir = tempDataDir();
    const docker: FakeDocker = makeFakeDocker(() => ({ ps: { stdout: '' }, network: { stdout: '' } }));
    cleanups.push(() => {
      rmSync(docker.dir, { recursive: true, force: true });
    });
    const settings: LocalDockerSettings = {
      enabled: true,
      terraformBin: 'terraform',
      dockerHost: null,
      home: dataDir,
      path: `${docker.dir}:/usr/bin:/bin`,
      dataDir,
      modulesDir: path.join(dataDir, 'modules'),
      providerLockFile: path.join(dataDir, 'lock'),
      postgresBaseImage: PG_BASE,
      logger: createLogger({ service: 'worker', level: 'error', version: '0.0.0', env: 'development' }),
    };
    await discoverHost(settings, new AbortController().signal);
    const starts = docker
      .calls()
      .filter((c) => c.event === 'start')
      .map((c) => c.args ?? []);
    const ps = starts.find((a) => a[0] === 'ps') ?? [];
    const network = starts.find((a) => a[0] === 'network') ?? [];
    expect(ps).toContain('label=cloudforge.managed=true');
    expect(network).toContain('label=cloudforge.managed=true');
    expect(ps.join(' ')).not.toMatch(/--filter cloudforge\.managed/);
  });
});
