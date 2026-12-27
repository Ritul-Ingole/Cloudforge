import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createLogger } from '@cloudforge/core';
import { afterEach, describe, expect, it } from 'vitest';
import { AdapterError, createLocalDockerAdapter, layoutOf } from '../../src/index.js';
import type { LocalDockerSettings } from '../../src/index.js';
import { makeFakeDocker, PG_BASE, type FakeDocker } from '../build/helpers.js';
import { makeCtx, tempDataDir } from '../helpers.js';
import { makeFakeTerraform, type FakeTerraform } from '../terraform/helpers.js';
import { ENV, ORG, TARGET } from './helpers.js';

/**
 * Destroy removes the objects of the environment that Terraform does not record (FR-ENV-03). A crash during apply can
 * leave a running container that is not in the state; it keeps its network in use, so the Terraform destroy would
 * time out. The Docker double here is stateful: it filters by label, refuses a filter without a valid key, and
 * forgets what is removed.
 *
 * @see docs/specs/TERRAFORM_EXECUTION.md
 */

const REPO = path.resolve(import.meta.dirname, '../../../..');
const OTHER_ENV = '0193f6a2-0000-7000-8000-0000000000e2';
const OTHER_ORG = '0193f6a2-0000-7000-8000-000000000002';
const id = (c: string): string => c.repeat(64);

const TRACKED = id('1');
const UNTRACKED = id('2');
const NET_TRACKED = id('3');
const NET_UNTRACKED = id('4');
const FOREIGN_ENV = id('5');
const FOREIGN_ORG = id('6');
const NOT_MANAGED = id('7');
const NO_LABELS = id('8');
const FOREIGN_NET = id('9');
const RELABELLED = id('a');

type Obj = {
  kind: 'container' | 'network';
  id: string;
  name: string;
  labels: Record<string, string>;
  inspectLabels?: Record<string, string>;
};

const owned = (org: string, env: string, managed = 'true'): Record<string, string> => ({
  'cloudforge.managed': managed,
  'cloudforge.org': org,
  'cloudforge.env': env,
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

type Rig = {
  adapter: ReturnType<typeof createLocalDockerAdapter>;
  dataDir: string;
  docker: FakeDocker;
  tf: FakeTerraform;
  logs: { level: string; message: string }[];
  ctx: ReturnType<typeof makeCtx>['ctx'];
  /** Ids still present in the Docker double. */
  remaining(): string[];
  /** Docker calls of one kind, as argv. */
  dockerCalls(first: string, second?: string): string[][];
};

/** One adapter on a fake Terraform and a stateful fake Docker. `apply` is the fake Terraform's apply behaviour. */
function rig(objects: Obj[], apply: Record<string, unknown> = {}): Rig {
  const dataDir = tempDataDir();
  const tf = makeFakeTerraform(() => ({
    version: { stdout: JSON.stringify({ terraform_version: '1.16.7' }) },
    init: {},
    plan: { planContent: 'FAKE-PLAN\n' },
    show: {
      stdout: JSON.stringify({ format_version: '1.2', terraform_version: '1.16.7', resource_changes: [] }),
    },
    apply,
  }));
  const statePath = (dir: string): string => path.join(dir, 'objects.json');
  const docker = makeFakeDocker((dir) => ({
    version: { stdout: '29.10.2\n' },
    objects,
    statePath: statePath(dir),
  }));
  cleanups.push(() => {
    rmSync(tf.dir, { recursive: true, force: true });
    rmSync(docker.dir, { recursive: true, force: true });
  });
  const settings: LocalDockerSettings = {
    enabled: true,
    terraformBin: tf.bin,
    dockerHost: null,
    home: dataDir,
    path: `${docker.dir}:/usr/bin:/bin`,
    dataDir,
    modulesDir: path.join(REPO, 'infra/modules/local-docker'),
    providerLockFile: path.join(REPO, 'infra/provider-locks/local-docker/.terraform.lock.hcl'),
    postgresBaseImage: PG_BASE,
    logger: createLogger({ service: 'worker', level: 'error', version: '0.0.0', env: 'development' }),
  };
  const logs: { level: string; message: string }[] = [];
  const { ctx } = makeCtx(dataDir, {
    log: (level, message) => {
      logs.push({ level, message });
      return Promise.resolve();
    },
  });
  return {
    adapter: createLocalDockerAdapter(settings),
    dataDir,
    docker,
    tf,
    logs,
    ctx,
    remaining: () => {
      const file = statePath(docker.dir);
      const list: Obj[] = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Obj[]) : objects;
      return list.map((o) => o.id);
    },
    dockerCalls: (first, second) =>
      docker
        .calls()
        .filter(
          (c) =>
            c.event === 'start' && c.args?.[0] === first && (second === undefined || c.args[1] === second),
        )
        .map((c) => c.args ?? []),
  };
}

/** A Terraform state that records these docker ids, written where the adapter keeps it. */
function writeState(r: Rig, records: { type: 'docker_container' | 'docker_network'; id: string }[]): void {
  const layout = layoutOf(r.dataDir, ORG, ENV);
  mkdirSync(layout.stateDir, { recursive: true });
  writeFileSync(
    layout.stateFile,
    JSON.stringify({
      version: 4,
      resources: records.map((x) => ({
        type: x.type,
        name: 'this',
        instances: [{ attributes: { id: x.id } }],
      })),
    }),
  );
}

/** Plans the destroy (so a saved plan exists), then destroys. */
async function planAndDestroy(r: Rig): Promise<void> {
  await r.adapter.planDestroy({ target: TARGET, environmentId: ENV, lastAppliedCandidate: null }, r.ctx);
  await r.adapter.destroy({ target: TARGET, artifact: null, lastAppliedCandidate: null }, r.ctx);
}

const container = (cid: string, name: string, labels: Record<string, string>): Obj => ({
  kind: 'container',
  id: cid,
  name,
  labels,
});
const network = (nid: string, name: string, labels: Record<string, string>): Obj => ({
  kind: 'network',
  id: nid,
  name,
  labels,
});

/** Objects of this environment (tracked and untracked) and of everything that must be left alone. */
function world(): Obj[] {
  return [
    container(TRACKED, 'cf-api', owned(ORG, ENV)),
    container(UNTRACKED, 'cf-db', owned(ORG, ENV)),
    network(NET_UNTRACKED, 'cf-net', owned(ORG, ENV)),
    container(FOREIGN_ENV, 'other-env', owned(ORG, OTHER_ENV)),
    container(FOREIGN_ORG, 'other-org', owned(OTHER_ORG, ENV)),
    container(NOT_MANAGED, 'unmanaged', owned(ORG, ENV, 'false')),
    container(NO_LABELS, 'plain', {}),
    network(FOREIGN_NET, 'other-net', owned(ORG, OTHER_ENV)),
  ];
}

describe('destroy removes env-labelled objects that Terraform does not record', () => {
  it('refuses a destroy whose saved plan file changed, with TF_PLAN_STALE, before any container is removed', async () => {
    const r = rig(world());
    writeState(r, [{ type: 'docker_container', id: TRACKED }]);
    await r.adapter.planDestroy({ target: TARGET, environmentId: ENV, lastAppliedCandidate: null }, r.ctx);
    writeFileSync(layoutOf(r.dataDir, ORG, ENV).planFile, 'TAMPERED-PLAN\n');

    await expect(
      r.adapter.destroy({ target: TARGET, artifact: null, lastAppliedCandidate: null }, r.ctx),
    ).rejects.toMatchObject({ code: 'TF_PLAN_STALE' });

    // Nothing was removed: the untracked container is still there, and Terraform never ran apply-plan.
    expect(r.dockerCalls('rm')).toEqual([]);
    expect(r.remaining()).toContain(UNTRACKED);
    expect(r.tf.calls().filter((c) => c.event === 'start' && c.args?.[0] === 'apply')).toEqual([]);
  });

  it('T-NET-01 removes an untracked container before the Terraform destroy and leaves the tracked one and every foreign object', async () => {
    const r = rig(world(), { exitCode: 1 });
    writeState(r, [{ type: 'docker_container', id: TRACKED }]);
    await expect(planAndDestroy(r)).rejects.toMatchObject({ code: 'TF_DESTROY_FAILED' });

    // The Terraform destroy failed, yet the sweep had already run: containers go before Terraform.
    expect(r.dockerCalls('rm')).toEqual([['rm', '-f', '-v', UNTRACKED]]);
    // The network sweep follows a successful destroy only.
    expect(r.dockerCalls('network', 'rm')).toEqual([]);
    expect(r.remaining()).not.toContain(UNTRACKED);
    for (const kept of [
      TRACKED,
      FOREIGN_ENV,
      FOREIGN_ORG,
      NOT_MANAGED,
      NO_LABELS,
      FOREIGN_NET,
      NET_UNTRACKED,
    ]) {
      expect(r.remaining()).toContain(kept);
    }
  });

  it('T-NET-01 lists by all three ownership labels, never by managed alone and never by name', async () => {
    const r = rig(world());
    writeState(r, [{ type: 'docker_container', id: TRACKED }]);
    await planAndDestroy(r);

    const listings = [...r.dockerCalls('ps'), ...r.dockerCalls('network', 'ls')].filter((a) =>
      a.includes('-q'),
    );
    expect(listings.length).toBeGreaterThan(0);
    for (const argv of listings) {
      const filters = argv.filter((_, i) => argv[i - 1] === '--filter');
      expect(filters).toEqual([
        'label=cloudforge.managed=true',
        `label=cloudforge.org=${ORG}`,
        `label=cloudforge.env=${ENV}`,
      ]);
    }
    for (const argv of [...r.dockerCalls('rm'), ...r.dockerCalls('network', 'rm')]) {
      for (const arg of argv.slice(-1)) expect(arg).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it('T-NET-01 removes the env-labelled network the state does not record after a successful destroy', async () => {
    const r = rig(world());
    writeState(r, [{ type: 'docker_container', id: TRACKED }]);
    await planAndDestroy(r);

    expect(r.dockerCalls('rm')).toEqual([['rm', '-f', '-v', UNTRACKED]]);
    expect(r.dockerCalls('network', 'rm')).toEqual([['network', 'rm', NET_UNTRACKED]]);
    expect(r.remaining()).toContain(FOREIGN_NET);
    expect(r.remaining()).not.toContain(NET_UNTRACKED);
  });

  it('T-NET-01 a network the state records is left for Terraform', async () => {
    const r = rig([...world(), network(NET_TRACKED, 'cf-tracked-net', owned(ORG, ENV))]);
    writeState(r, [
      { type: 'docker_container', id: TRACKED },
      { type: 'docker_network', id: NET_TRACKED },
    ]);
    await planAndDestroy(r);
    expect(r.dockerCalls('network', 'rm').flat()).not.toContain(NET_TRACKED);
    expect(r.remaining()).toContain(NET_TRACKED);
  });

  it('T-NET-01 with no state file it removes every object that carries this environment labels and nothing else', async () => {
    const r = rig(world());
    await r.adapter.destroy({ target: TARGET, artifact: null, lastAppliedCandidate: null }, r.ctx);

    expect(r.dockerCalls('rm').map((a) => a[3])).toEqual([TRACKED, UNTRACKED]);
    expect(r.dockerCalls('rm').every((a) => a.slice(0, 3).join(' ') === 'rm -f -v')).toBe(true);
    expect(r.dockerCalls('network', 'rm')).toEqual([['network', 'rm', NET_UNTRACKED]]);
    const ran = r.tf
      .calls()
      .filter((c) => c.event === 'start')
      .map((c) => c.args?.[0]);
    expect(ran).not.toContain('init');
    expect(ran).not.toContain('apply');
    expect(r.remaining().sort()).toEqual(
      [FOREIGN_ENV, FOREIGN_ORG, NOT_MANAGED, NO_LABELS, FOREIGN_NET].sort(),
    );
  });

  it('T-NET-01 a second destroy removes nothing and does not fail', async () => {
    const r = rig(world());
    await r.adapter.destroy({ target: TARGET, artifact: null, lastAppliedCandidate: null }, r.ctx);
    const afterFirst = r.dockerCalls('rm').length + r.dockerCalls('network', 'rm').length;
    await r.adapter.destroy({ target: TARGET, artifact: null, lastAppliedCandidate: null }, r.ctx);
    expect(r.dockerCalls('rm').length + r.dockerCalls('network', 'rm').length).toBe(afterFirst);
  });

  it('T-NET-01 inspects the labels again and leaves an object whose labels no longer match', async () => {
    const stale: Obj = {
      ...container(RELABELLED, 'moved', owned(ORG, ENV)),
      inspectLabels: owned(ORG, OTHER_ENV),
    };
    const r = rig([stale]);
    await r.adapter.destroy({ target: TARGET, artifact: null, lastAppliedCandidate: null }, r.ctx);

    expect(r.dockerCalls('inspect').length).toBeGreaterThan(0);
    expect(r.dockerCalls('rm')).toEqual([]);
    expect(r.remaining()).toEqual([RELABELLED]);
    expect(r.logs.some((l) => l.level === 'warn' && l.message.includes(RELABELLED.slice(0, 12)))).toBe(true);
  });

  it('T-NET-01 logs a count and short ids, never label values', async () => {
    const r = rig(world());
    writeState(r, [{ type: 'docker_container', id: TRACKED }]);
    await planAndDestroy(r);

    const lines = r.logs.map((l) => l.message).filter((m) => m.startsWith('Removed'));
    expect(lines).toEqual([
      `Removed 1 container(s) that the Terraform state does not record: ${UNTRACKED.slice(0, 12)}.`,
      `Removed 1 network(s) that the Terraform state does not record: ${NET_UNTRACKED.slice(0, 12)}.`,
    ]);
    for (const line of lines) {
      expect(line).not.toContain(ORG);
      expect(line).not.toContain(ENV);
      expect(line).not.toContain(UNTRACKED);
    }
  });

  it('T-NET-01 an unreadable state file removes nothing and fails TF_DESTROY_FAILED', async () => {
    const r = rig(world());
    writeState(r, [{ type: 'docker_container', id: TRACKED }]);
    await r.adapter.planDestroy({ target: TARGET, environmentId: ENV, lastAppliedCandidate: null }, r.ctx);
    writeFileSync(layoutOf(r.dataDir, ORG, ENV).stateFile, '{ not json');

    const failure: unknown = await r.adapter
      .destroy({ target: TARGET, artifact: null, lastAppliedCandidate: null }, r.ctx)
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(failure).toBeInstanceOf(AdapterError);
    expect((failure as AdapterError).code).toBe('TF_DESTROY_FAILED');
    expect(r.dockerCalls('rm')).toEqual([]);
    expect(r.dockerCalls('network', 'rm')).toEqual([]);
  });
});

describe('removeLeftovers uses the same rule', () => {
  it('T-NET-01 removes this environment objects with -v and leaves the foreign ones', async () => {
    const r = rig(world());
    const result = await r.adapter.removeLeftovers?.({ organizationId: ORG, environmentId: ENV }, r.ctx);

    expect(result?.removed).toBe(3);
    expect(r.dockerCalls('rm')).toEqual([
      ['rm', '-f', '-v', TRACKED],
      ['rm', '-f', '-v', UNTRACKED],
    ]);
    expect(r.dockerCalls('network', 'rm')).toEqual([['network', 'rm', NET_UNTRACKED]]);
    expect(r.remaining().sort()).toEqual(
      [FOREIGN_ENV, FOREIGN_ORG, NOT_MANAGED, NO_LABELS, FOREIGN_NET].sort(),
    );
  });
});

describe('the Docker double refuses what the real daemon refuses', () => {
  it('T-NET-01 a filter without a valid key is an error, and a valid label filter selects by label', () => {
    const r = rig(world());
    const run = (...argv: string[]): { code: number; out: string; err: string } => {
      try {
        const out = execFileSync(r.docker.bin, argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        return { code: 0, out, err: '' };
      } catch (e) {
        const x = e as { status: number; stdout: string; stderr: string };
        return { code: x.status, out: x.stdout, err: x.stderr };
      }
    };
    const bare = run('ps', '-a', '-q', '--no-trunc', '--filter', 'cloudforge.managed=true');
    expect(bare.code).toBe(1);
    expect(bare.err).toContain("Invalid filter 'cloudforge.managed'");

    const good = run('ps', '-a', '-q', '--no-trunc', '--filter', `label=cloudforge.env=${ENV}`);
    expect(good.code).toBe(0);
    expect(good.out.split('\n').filter(Boolean).sort()).toEqual(
      [TRACKED, UNTRACKED, NOT_MANAGED, FOREIGN_ORG].sort(),
    );
  });
});
