import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AppError, canonicalJson, delay, sha256Hex } from '@cloudforge/core';
import type { SimulatorFault } from '@cloudforge/contracts';
import { describe, expect, it } from 'vitest';
import { AdapterError, AdapterProcessCrash, checkConformance, createSimulatedAdapter } from '../src/index.js';
import type { AdapterContext, ImageRef, PrepareInput, SimulatorFs } from '../src/index.js';
import { COMMIT, ENV, ORG, makeCtx, notesSimCandidate, simTarget, tempDataDir } from './helpers.js';

const adapter = createSimulatedAdapter();
const candidate = notesSimCandidate();
const ADDRESSES = candidate.ir.resources.map((r) => r.address).sort();
const stateFile = (dataDir: string, env = ENV) => path.join(dataDir, 'simulated', ORG, `${env}.json`);
const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;

const prepareInput = (target = simTarget(), over: Partial<PrepareInput> = {}): PrepareInput => ({
  target,
  candidate,
  secrets: { kind: 'values', values: {} },
  buildSpecs: [],
  planId: 'p1',
  action: 'create',
  source: { dir: null, commitSha: COMMIT, repositoryId: 'r1', trustedForBuild: true },
  existingImages: [],
  ...over,
});

const applyInput = (target = simTarget(), digest?: string) => ({
  target,
  candidate,
  images: [],
  artifact: null,
  expectedConfigDigest: digest ?? sha256Hex(canonicalJson(candidate.ir)),
  secrets: { kind: 'values' as const, values: {} },
});

const fault = (f: Partial<SimulatorFault> & Pick<SimulatorFault, 'point' | 'mode'>): SimulatorFault => ({
  times: 1,
  ...f,
});

const failure = async (run: () => Promise<unknown>): Promise<unknown> =>
  run().then(
    () => null,
    (e: unknown) => e,
  );

describe('full lifecycle on a notes-sim candidate', () => {
  it('prepare, apply, observe, health, planDestroy, destroy, observe empty', async () => {
    const dataDir = tempDataDir();
    const { ctx } = makeCtx(dataDir);
    const target = simTarget();

    const prepared = await adapter.prepare(prepareInput(target), ctx);
    expect(prepared.artifact).toBeNull();
    expect(prepared.configDigest).toBe(sha256Hex(canonicalJson(candidate.ir)));
    expect(prepared.summary.counts).toEqual({ create: 4, update: 0, replace: 0, delete: 0, noop: 0 });
    expect(prepared.summary.changes.map((c) => c.address)).toEqual(ADDRESSES);
    expect(prepared.summary.changes.every((c) => c.actions === 'create')).toBe(true);
    expect(prepared.images.map((i) => [i.component, i.kind, i.reused])).toEqual([
      ['api', 'container', false],
      ['db', 'postgres', false],
      ['web', 'container', false],
    ]);
    const api = prepared.images[0] as ImageRef;
    expect(api.digest).toBe(`sha256:${sha256Hex(`${COMMIT}:api:${api.buildKey}`)}`);
    expect(prepared.summary.imageDigests).toEqual(
      Object.fromEntries(prepared.images.map((i) => [i.component, i.digest])),
    );
    // Nothing is written by prepare.
    expect(() => statSync(stateFile(dataDir))).toThrow();

    const applied = await adapter.apply(applyInput(target, prepared.configDigest), ctx);
    const state = readJson(stateFile(dataDir)) as {
      resources: { address: string; providerId: string; labels: Record<string, string> }[];
      faultCounters: object;
      namingPrefix: string;
    };
    expect(state.resources.map((r) => r.address)).toEqual(ADDRESSES);
    expect(state.faultCounters).toEqual({});
    expect(state.namingPrefix).toBe(candidate.ir.naming.prefix);
    const first = state.resources[0];
    expect(first?.providerId).toBe(`sim-${sha256Hex(ENV + (first?.address ?? '')).slice(0, 12)}`);
    expect(first?.labels['cloudforge.env']).toBe(ENV);
    expect(applied.outputs['endpoints']).toBeDefined();

    const observed = await adapter.observe(
      { target, mode: 'environment', environmentId: ENV, expected: candidate.ir.resources },
      ctx,
    );
    expect(observed.resources.map((r) => r.address)).toEqual(ADDRESSES);
    expect(observed.resources.every((r) => r.present)).toBe(true);
    expect(observed.endpoints.map((e) => e.component)).toEqual(['api', 'web']);

    const health = await adapter.verifyHealth(
      { target, candidate, endpoints: observed.endpoints, timeoutSeconds: 5 },
      ctx,
    );
    expect(health.healthy).toBe(true);
    expect(health.checks).toEqual([
      { component: 'api', attempts: 1, lastStatus: 200, ok: true, error: null },
      { component: 'web', attempts: 1, lastStatus: 200, ok: true, error: null },
    ]);

    const plan = await adapter.planDestroy(
      { target, environmentId: ENV, lastAppliedCandidate: candidate },
      ctx,
    );
    expect(plan.empty).toBe(false);
    expect(plan.summary.counts.delete).toBe(4);
    expect(
      plan.summary.changes.every((c) => c.actions === 'delete' && c.labels['cloudforge.env'] === ENV),
    ).toBe(true);

    await adapter.destroy({ target, artifact: null, lastAppliedCandidate: candidate }, ctx);
    const after = await adapter.observe(
      { target, mode: 'environment', environmentId: ENV, expected: [] },
      ctx,
    );
    expect(after).toEqual({ resources: [], endpoints: [] });
    expect(
      (await adapter.planDestroy({ target, environmentId: ENV, lastAppliedCandidate: candidate }, ctx)).empty,
    ).toBe(true);
  });

  it('an update plan compares with the state: existing is no-op, a state-only resource is a delete', async () => {
    const dataDir = tempDataDir();
    const { ctx } = makeCtx(dataDir);
    const target = simTarget();
    await adapter.apply(applyInput(target), ctx);
    const file = stateFile(dataDir);
    const state = readJson(file) as { resources: object[] };
    state.resources.push({
      address: 'module.old.sim_container.this',
      type: 'sim_container',
      providerId: 'sim-x',
      labels: {},
    });
    writeFileSync(file, JSON.stringify(state));

    const prepared = await adapter.prepare(prepareInput(target, { action: 'update' }), ctx);
    expect(prepared.summary.counts).toEqual({ create: 0, update: 0, replace: 0, delete: 1, noop: 4 });
    expect(prepared.summary.changes.find((c) => c.actions === 'delete')?.address).toBe(
      'module.old.sim_container.this',
    );
  });

  it('destroy and planDestroy on a missing state file are an empty plan and a no-op', async () => {
    const dataDir = tempDataDir();
    const { ctx } = makeCtx(dataDir);
    const target = simTarget();
    const plan = await adapter.planDestroy({ target, environmentId: ENV, lastAppliedCandidate: null }, ctx);
    expect(plan).toMatchObject({ empty: true, artifact: null });
    expect(plan.summary.changes).toEqual([]);
    await adapter.destroy({ target, artifact: null, lastAppliedCandidate: null }, ctx);
    expect(() => statSync(stateFile(dataDir))).toThrow();
  });

  it('reuses an existing image with the same build key', async () => {
    const { ctx } = makeCtx(tempDataDir());
    const first = await adapter.prepare(prepareInput(), ctx);
    const existing = {
      ...(first.images[0] as ImageRef),
      ref: 'sim.invalid/earlier',
      digest: `sha256:${'f'.repeat(64)}`,
    };
    const second = await adapter.prepare(prepareInput(simTarget(), { existingImages: [existing] }), ctx);
    expect(second.images[0]).toMatchObject({
      component: 'api',
      reused: true,
      digest: existing.digest,
      ref: existing.ref,
    });
    expect(second.images.slice(1).every((i) => !i.reused)).toBe(true);
    expect(second.summary.imageDigests['api']).toBe(existing.digest);
  });

  it('is deterministic: the same input gives the same plan digest', async () => {
    const { ctx } = makeCtx(tempDataDir());
    const a = await adapter.prepare(prepareInput(), ctx);
    const b = await adapter.prepare(prepareInput(), ctx);
    expect(a.executionPlanDigest).toBe(b.executionPlanDigest);
    expect(a.executionPlanDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses to apply a configuration that differs from the planned one', async () => {
    const { ctx } = makeCtx(tempDataDir());
    const error = await failure(() => adapter.apply(applyInput(simTarget(), 'f'.repeat(64)), ctx));
    expect(error).toBeInstanceOf(AdapterError);
    expect(error).toMatchObject({ code: 'APPROVAL_INVALID_AT_EXECUTION' });
  });
});

describe('endpoints and hostnames', () => {
  it('every simulator hostname is lower-case, ends in .invalid and has labels of at most 63 characters', async () => {
    const dataDir = tempDataDir();
    const { ctx } = makeCtx(dataDir);
    const target = simTarget();
    await adapter.apply(applyInput(target), ctx);
    const observed = await adapter.observe(
      { target, mode: 'environment', environmentId: ENV, expected: [] },
      ctx,
    );
    expect(observed.endpoints.length).toBeGreaterThan(0);
    for (const endpoint of observed.endpoints) {
      const url = new URL(endpoint.url);
      expect(url.protocol).toBe('http:');
      expect(url.hostname).toBe(url.hostname.toLowerCase());
      expect(url.hostname.endsWith('.sim.cloudforge.invalid')).toBe(true);
      for (const label of url.hostname.split('.'))
        expect(label).toMatch(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/);
      expect(endpoint.url).toBe(
        `http://${endpoint.component}.${candidate.ir.naming.prefix}.sim.cloudforge.invalid`,
      );
    }
  });
});

describe('state files', () => {
  it('directories are 0700 and files 0600', async () => {
    const dataDir = tempDataDir();
    await adapter.apply(applyInput(), makeCtx(dataDir).ctx);
    const file = stateFile(dataDir);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(dataDir, 'simulated')).mode & 0o777).toBe(0o700);
  });

  it('a failed rename removes the temporary file and leaves the old file intact', async () => {
    const dataDir = tempDataDir();
    const real = createSimulatedAdapter();
    await real.apply(applyInput(), makeCtx(dataDir).ctx);
    const file = stateFile(dataDir);
    const before = readFileSync(file, 'utf8');

    let renames = 0;
    const crashing: SimulatorFs = {
      mkdir: (p, o) => import('node:fs/promises').then((f) => f.mkdir(p, o)),
      readFile: (p, e) => import('node:fs/promises').then((f) => f.readFile(p, e)),
      writeFile: (p, d, o) => import('node:fs/promises').then((f) => f.writeFile(p, d, o)),
      rename: () => {
        renames += 1;
        return Promise.reject(new Error('crash between write and rename'));
      },
      rm: (p, o) => import('node:fs/promises').then((f) => f.rm(p, o)),
      readdir: (p) => import('node:fs/promises').then((f) => f.readdir(p)),
    };
    const target = simTarget();
    const error = await failure(() =>
      createSimulatedAdapter(crashing).destroy(
        { target, artifact: null, lastAppliedCandidate: null },
        makeCtx(dataDir).ctx,
      ),
    );
    expect(error).toMatchObject({ message: 'crash between write and rename' });
    expect(renames).toBe(1);
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(readdirSync(path.dirname(file))).toEqual([`${ENV}.json`]);
  });

  it('refuses ids that are not plain identifiers, and writes nothing outside the data directory', async () => {
    const dataDir = tempDataDir();
    for (const bad of ['../x', 'a/b', '', '..', 'x'.repeat(65), 'a b']) {
      const { ctx } = makeCtx(dataDir, { environmentId: bad });
      const error = await failure(() => adapter.apply(applyInput(), ctx));
      expect(error, bad).toBeInstanceOf(AppError);
      expect(error, bad).toMatchObject({ code: 'INTERNAL' });
    }
    const { ctx } = makeCtx(dataDir, { organizationId: '../x' });
    expect(await failure(() => adapter.apply(applyInput(), ctx))).toMatchObject({ code: 'INTERNAL' });
    expect(readdirSync(dataDir)).toEqual([]);
    expect(readdirSync(path.dirname(dataDir)).includes('x')).toBe(false);
  });

  it('discovery lists the resources of every state file and ignores temporary files', async () => {
    const dataDir = tempDataDir();
    const target = simTarget();
    const other = '0193f6a2-0000-7000-8000-0000000000e2';
    await adapter.apply(applyInput(target), makeCtx(dataDir).ctx);
    await adapter.apply(applyInput(target), makeCtx(dataDir, { environmentId: other }).ctx);
    mkdirSync(path.join(dataDir, 'simulated', ORG), { recursive: true });
    writeFileSync(path.join(dataDir, 'simulated', ORG, `${ENV}.json.abc.tmp`), 'not json');
    const found = await adapter.observe({ target, mode: 'discovery' }, makeCtx(dataDir).ctx);
    expect(found.resources).toHaveLength(8);
    expect(new Set(found.resources.map((r) => r.labels['cloudforge.env']))).toEqual(new Set([ENV]));
  });
});

describe('fault injection', () => {
  const target = (...faults: SimulatorFault[]) => simTarget({ faults });
  const counters = (dataDir: string) =>
    (readJson(stateFile(dataDir)) as { faultCounters: object }).faultCounters;

  it('build fail: BUILD_FAILED, consumed `times` times, then the build works; the counter is kept in a state file with no resources', async () => {
    const dataDir = tempDataDir();
    const { ctx } = makeCtx(dataDir);
    const t = target(fault({ point: 'build', mode: 'fail', times: 2 }));
    for (let i = 0; i < 2; i += 1) {
      const error = await failure(() => adapter.prepare(prepareInput(t), ctx));
      expect(error).toBeInstanceOf(AdapterError);
      expect(error).toMatchObject({ code: 'BUILD_FAILED' });
    }
    expect(readJson(stateFile(dataDir))).toEqual({ resources: [], faultCounters: { 'build:fail': 2 } });
    expect((await adapter.prepare(prepareInput(t), ctx)).images).toHaveLength(3);
  });

  it('a build fault for one component is not consumed while that component is not built', async () => {
    const dataDir = tempDataDir();
    const { ctx } = makeCtx(dataDir);
    const t = target(fault({ point: 'build', mode: 'fail', component: 'web' }));
    const all = await adapter.prepare(prepareInput(t), ctx).then(
      () => null,
      (e: unknown) => e,
    );
    expect(all).toMatchObject({ code: 'BUILD_FAILED' }); // web is built, so the fault applies
    const prepared = await adapter.prepare(prepareInput(t), ctx); // consumed once; now the build works
    const reuse = prepared.images.map((i) => ({ ...i }));
    const faultAgain = target(fault({ point: 'build', mode: 'fail', component: 'web' }));
    // Every image reused: nothing is built, so the fault is neither raised nor consumed.
    const skipped = await adapter.prepare(
      prepareInput(faultAgain, { existingImages: reuse }),
      makeCtx(tempDataDir()).ctx,
    );
    expect(skipped.images.every((i) => i.reused)).toBe(true);
  });

  it('plan lock_held gives TF_LOCK_HELD and plan fail gives TF_PLAN_FAILED', async () => {
    const { ctx } = makeCtx(tempDataDir());
    const held = await failure(() =>
      adapter.prepare(prepareInput(target(fault({ point: 'plan', mode: 'lock_held' }))), ctx),
    );
    expect(held).toMatchObject({ code: 'TF_LOCK_HELD' });
    const failed = await failure(() =>
      adapter.prepare(
        prepareInput(target(fault({ point: 'plan', mode: 'fail' }))),
        makeCtx(tempDataDir()).ctx,
      ),
    );
    expect(failed).toMatchObject({ code: 'TF_PLAN_FAILED' });
  });

  it('apply fail writes no resources, with the configured code', async () => {
    const dataDir = tempDataDir();
    const { ctx } = makeCtx(dataDir);
    const t = target(fault({ point: 'apply', mode: 'fail', code: 'TF_INIT_FAILED' }));
    const error = await failure(() => adapter.apply(applyInput(t), ctx));
    expect(error).toMatchObject({ code: 'TF_INIT_FAILED' });
    expect(readJson(stateFile(dataDir))).toEqual({ resources: [], faultCounters: { 'apply:fail': 1 } });
  });

  it('apply fail with an unknown code falls back to TF_APPLY_FAILED', async () => {
    const { ctx } = makeCtx(tempDataDir());
    const t = target(fault({ point: 'apply', mode: 'fail', code: 'NOT_A_CODE' }));
    expect(await failure(() => adapter.apply(applyInput(t), ctx))).toMatchObject({ code: 'TF_APPLY_FAILED' });
  });

  it('apply partial writes ceil(n/2) resources sorted by address, then throws AdapterError TF_APPLY_FAILED', async () => {
    const dataDir = tempDataDir();
    const { ctx } = makeCtx(dataDir);
    const t = target(fault({ point: 'apply', mode: 'partial' }));
    const error = await failure(() => adapter.apply(applyInput(t), ctx));
    expect(error).toBeInstanceOf(AdapterError);
    expect(error).toMatchObject({ code: 'TF_APPLY_FAILED' });
    const state = readJson(stateFile(dataDir)) as { resources: { address: string }[]; faultCounters: object };
    expect(state.resources.map((r) => r.address)).toEqual(
      ADDRESSES.slice(0, Math.ceil(ADDRESSES.length / 2)),
    );
    expect(state.faultCounters).toEqual({ 'apply:partial': 1 });
  });

  it('apply partial with an odd number of resources writes the larger half', async () => {
    const dataDir = tempDataDir();
    const { ctx } = makeCtx(dataDir);
    const odd = { ...candidate, ir: { ...candidate.ir, resources: candidate.ir.resources.slice(0, 3) } };
    const t = target(fault({ point: 'apply', mode: 'partial' }));
    await failure(() =>
      adapter.apply(
        { ...applyInput(t), candidate: odd, expectedConfigDigest: sha256Hex(canonicalJson(odd.ir)) },
        ctx,
      ),
    );
    expect((readJson(stateFile(dataDir)) as { resources: unknown[] }).resources).toHaveLength(2);
  });

  it('apply unknown writes every resource, then throws AdapterProcessCrash (not an AdapterError)', async () => {
    const dataDir = tempDataDir();
    const { ctx } = makeCtx(dataDir);
    const t = target(fault({ point: 'apply', mode: 'unknown' }));
    const error = await failure(() => adapter.apply(applyInput(t), ctx));
    expect(error).toBeInstanceOf(AdapterProcessCrash);
    expect(error).not.toBeInstanceOf(AdapterError);
    expect((readJson(stateFile(dataDir)) as { resources: unknown[] }).resources).toHaveLength(
      ADDRESSES.length,
    );
  });

  it('plan unexpected_resource adds one resource the IR does not know, once, and the plan does not conform', async () => {
    const t = target(fault({ point: 'plan', mode: 'unexpected_resource' }));
    const dataDir = tempDataDir();
    const first = await adapter.prepare(prepareInput(t), makeCtx(dataDir).ctx);
    expect(first.summary.changes.map((c) => c.address)).toContain('sim_unexpected.extra');
    expect(checkConformance(first.summary, candidate.ir, 'create').unexpected).toEqual([
      { address: 'sim_unexpected.extra', actions: 'create' },
    ]);
    const second = await adapter.prepare(prepareInput(t), makeCtx(dataDir).ctx);
    expect(second.summary.changes.map((c) => c.address)).not.toContain('sim_unexpected.extra');
  });

  it('apply lock_held gives TF_LOCK_HELD', async () => {
    const { ctx } = makeCtx(tempDataDir());
    const t = target(fault({ point: 'apply', mode: 'lock_held' }));
    expect(await failure(() => adapter.apply(applyInput(t), ctx))).toMatchObject({ code: 'TF_LOCK_HELD' });
  });

  it('faults of one key are consumed in list order', async () => {
    const dataDir = tempDataDir();
    const { ctx } = makeCtx(dataDir);
    const t = target(
      fault({ point: 'apply', mode: 'fail', code: 'TF_APPLY_FAILED' }),
      fault({ point: 'apply', mode: 'fail', code: 'TF_INIT_FAILED', times: 2 }),
    );
    const codes: unknown[] = [];
    for (let i = 0; i < 3; i += 1)
      codes.push(((await failure(() => adapter.apply(applyInput(t), ctx))) as AdapterError).code);
    expect(codes).toEqual(['TF_APPLY_FAILED', 'TF_INIT_FAILED', 'TF_INIT_FAILED']);
    await adapter.apply(applyInput(t), ctx);
    expect(counters(dataDir)).toEqual({ 'apply:fail': 3 });
  });

  it('health fail: unhealthy with lastStatus 503 for every component, or only for the named one', async () => {
    const dataDir = tempDataDir();
    const { ctx } = makeCtx(dataDir);
    const endpoints = [
      { component: 'api', url: 'http://api.x.sim.cloudforge.invalid', protocol: 'http' as const },
      { component: 'web', url: 'http://web.x.sim.cloudforge.invalid', protocol: 'http' as const },
    ];
    const all = await adapter.verifyHealth(
      { target: target(fault({ point: 'health', mode: 'fail' })), candidate, endpoints, timeoutSeconds: 1 },
      ctx,
    );
    expect(all.healthy).toBe(false);
    expect(all.checks.map((c) => [c.component, c.lastStatus, c.ok, c.error])).toEqual([
      ['api', 503, false, 'HTTP 503'],
      ['web', 503, false, 'HTTP 503'],
    ]);
    const one = await adapter.verifyHealth(
      {
        target: target(fault({ point: 'health', mode: 'fail', component: 'web' })),
        candidate,
        endpoints,
        timeoutSeconds: 1,
      },
      makeCtx(tempDataDir()).ctx,
    );
    expect(one.checks.map((c) => [c.component, c.lastStatus, c.ok])).toEqual([
      ['api', 200, true],
      ['web', 503, false],
    ]);
  });

  it('destroy fail: TF_DESTROY_FAILED once, resources untouched, then the destroy works', async () => {
    const dataDir = tempDataDir();
    const { ctx } = makeCtx(dataDir);
    const t = target(fault({ point: 'destroy', mode: 'fail' }));
    await adapter.apply(applyInput(t), ctx);
    expect(
      await failure(() =>
        adapter.destroy({ target: t, artifact: null, lastAppliedCandidate: candidate }, ctx),
      ),
    ).toMatchObject({ code: 'TF_DESTROY_FAILED' });
    expect((readJson(stateFile(dataDir)) as { resources: unknown[] }).resources).toHaveLength(4);
    await adapter.destroy({ target: t, artifact: null, lastAppliedCandidate: candidate }, ctx);
    expect(readJson(stateFile(dataDir))).toMatchObject({
      resources: [],
      faultCounters: { 'destroy:fail': 1 },
    });
  });

  it('observe fail: TARGET_UNAVAILABLE', async () => {
    const { ctx } = makeCtx(tempDataDir());
    const t = target(fault({ point: 'observe', mode: 'fail' }));
    expect(await failure(() => adapter.observe({ target: t, mode: 'discovery' }, ctx))).toMatchObject({
      code: 'TARGET_UNAVAILABLE',
    });
    expect(await adapter.observe({ target: t, mode: 'discovery' }, ctx)).toEqual({
      resources: [],
      endpoints: [],
    });
  });
});

describe('delays and cancellation', () => {
  const sleepy = simTarget({ delays: { applyMsPerResource: 1000 } });

  it('a non-zero delay waits on the context clock and finishes when the fake clock has advanced', async () => {
    const dataDir = tempDataDir();
    const { ctx, clock } = makeCtx(dataDir);
    let done = false;
    const isDone = (): boolean => done; // read through a function: the flag changes across awaits
    const run = adapter.apply(applyInput(sleepy), ctx).then(() => {
      done = true;
    });
    await delay(60);
    expect(isDone()).toBe(false); // the fake clock has not moved
    for (let i = 0; i < 4 && !isDone(); i += 1) {
      clock.advance(1000);
      await delay(30);
    }
    await run;
    expect(isDone()).toBe(true);
    expect((readJson(stateFile(dataDir)) as { resources: unknown[] }).resources).toHaveLength(4);
  });

  it('aborting during a wait rejects and writes nothing', async () => {
    const dataDir = tempDataDir();
    const { ctx, abort } = makeCtx(dataDir);
    const run = failure(() => adapter.apply(applyInput(sleepy), ctx));
    await delay(30);
    abort.abort();
    const error = await run;
    expect((error as Error).name).toBe('AbortError');
    expect(() => statSync(stateFile(dataDir))).toThrow();
  });

  it.each([
    ['apply', (t: ReturnType<typeof simTarget>, ctx: AdapterContext) => adapter.apply(applyInput(t), ctx)],
    [
      'prepare (build)',
      (t: ReturnType<typeof simTarget>, ctx: AdapterContext) => adapter.prepare(prepareInput(t), ctx),
    ],
    [
      'health',
      (t: ReturnType<typeof simTarget>, ctx: AdapterContext) =>
        adapter.verifyHealth(
          {
            target: t,
            candidate,
            endpoints: [{ component: 'api', url: 'http://api.x.sim.cloudforge.invalid', protocol: 'http' }],
            timeoutSeconds: 1,
          },
          ctx,
        ),
    ],
    [
      'destroy',
      (t: ReturnType<typeof simTarget>, ctx: AdapterContext) =>
        adapter.destroy({ target: t, artifact: null, lastAppliedCandidate: null }, ctx),
    ],
    [
      'observe',
      (t: ReturnType<typeof simTarget>, ctx: AdapterContext) =>
        adapter.observe({ target: t, mode: 'discovery' }, ctx),
    ],
  ] as const)('hang at %s waits until the signal aborts, then rejects with its reason', async (name, run) => {
    const point = name === 'prepare (build)' ? 'build' : name;
    const t = simTarget({ faults: [fault({ point, mode: 'hang' })] });
    const { ctx, abort } = makeCtx(tempDataDir());
    let settled = false;
    const pending = failure(() => run(t, ctx)).then((e) => {
      settled = true;
      return e;
    });
    await delay(40);
    expect(settled).toBe(false);
    const reason = new Error('operation cancelled');
    abort.abort(reason);
    expect(await pending).toBe(reason);
  });

  it('a signal that is already aborted ends a hang at once', async () => {
    const { ctx, abort } = makeCtx(tempDataDir());
    abort.abort();
    const t = simTarget({ faults: [fault({ point: 'apply', mode: 'hang' })] });
    expect(((await failure(() => adapter.apply(applyInput(t), ctx))) as Error).name).toBe('AbortError');
  });
});
