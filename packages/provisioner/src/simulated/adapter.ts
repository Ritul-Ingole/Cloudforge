import fsPromises from 'node:fs/promises';
import { AppError, canonicalJson, delay, sha256Hex } from '@cloudforge/core';
import type {
  Endpoint,
  ExecutionChangeSummary,
  NormalizedChange,
  SimulatorFault,
} from '@cloudforge/contracts';
import type { EnvironmentIR } from '@cloudforge/compiler';
import { computeExecutionPlanDigest } from '../digest.js';
import { compareCodePoints } from '../sort.js';
import { AdapterError, AdapterProcessCrash } from '../types.js';
import type {
  AdapterContext,
  ImageRef,
  ProvisionerAdapter,
  ProvisionerTarget,
  SimulatorFs,
} from '../types.js';
import { faultError, hang, takeFault } from './faults.js';
import { EMPTY_STATE, listStates, readState, statePath, writeState } from './state.js';
import type { SimResource, SimState } from './state.js';

type SimConfig = {
  delays: { buildMs: number; planMs: number; applyMsPerResource: number; healthMs: number };
  faults: SimulatorFault[];
};

function configOf(target: ProvisionerTarget): SimConfig {
  if (target.config.kind !== 'simulated') {
    throw new AppError('INTERNAL', 'The simulated adapter needs a simulated target configuration.');
  }
  return { delays: target.config.delays, faults: target.config.faults };
}

/**
 * Waits `ms` on the context clock: it polls `ctx.clock.now()` against a deadline, so a fake clock decides how
 * long it lasts. Zero skips the wait. Rejects when the signal aborts.
 */
async function wait(ctx: AdapterContext, ms: number): Promise<void> {
  if (ms <= 0) return;
  const end = ctx.clock.now().getTime() + ms;
  for (;;) {
    const left = end - ctx.clock.now().getTime();
    if (left <= 0) return;
    await delay(Math.min(left, 10), ctx.signal);
  }
}

/**
 * SIMULATOR ONLY. The simulator's build key. CF-050 defines the real build key in `build/build-key.ts`
 * (`sha256(targetId|repositoryId|commitSha|component|buildConfigDigest)`); do not reuse this function there.
 */
function simulatorBuildKey(parts: {
  targetId: string;
  repositoryId: string;
  commitSha: string;
  component: string;
  kind: string;
  inputs: unknown;
}): string {
  const configDigest = sha256Hex(canonicalJson({ kind: parts.kind, inputs: parts.inputs }));
  return sha256Hex(
    [parts.targetId, parts.repositoryId, parts.commitSha, parts.component, configDigest].join('|'),
  );
}

const imageDigest = (commitSha: string, component: string, buildKey: string): string =>
  `sha256:${sha256Hex(`${commitSha}:${component}:${buildKey}`)}`;

const configDigestOf = (ir: EnvironmentIR): string => sha256Hex(canonicalJson(ir));

/** Resource labels: the environment labels plus the component of the module instance. */
function labelsFor(ir: EnvironmentIR, component: string | null): Record<string, string> {
  return component === null ? { ...ir.labels } : { ...ir.labels, 'cloudforge.component': component };
}

/** A lower-case DNS label of at most 63 characters, without trailing hyphens. */
const dnsLabel = (value: string): string => value.toLowerCase().slice(0, 63).replace(/-+$/, '');

/** Reserved `.invalid` TLD: nothing is ever reachable. */
function endpointOf(component: string, namingPrefix: string): Endpoint {
  return {
    component,
    url: `http://${dnsLabel(component)}.${dnsLabel(namingPrefix)}.sim.cloudforge.invalid`,
    protocol: 'http',
  };
}

function endpointsOf(state: SimState): Endpoint[] {
  if (state.namingPrefix === undefined) return [];
  const prefix = state.namingPrefix;
  return state.resources
    .filter((r) => r.type === 'sim_container')
    .flatMap((r) =>
      r.labels['cloudforge.component'] === undefined ? [] : [r.labels['cloudforge.component']],
    )
    .sort(compareCodePoints)
    .map((component) => endpointOf(component, prefix));
}

function summaryOf(
  changes: NormalizedChange[],
  configDigest: string,
  imageDigests: Record<string, string>,
): ExecutionChangeSummary {
  const sorted = [...changes].sort((a, b) => compareCodePoints(a.address, b.address));
  const count = (action: NormalizedChange['actions']): number =>
    sorted.filter((c) => c.actions === action).length;
  return {
    terraformVersion: null,
    providerVersions: {},
    configDigest,
    counts: {
      create: count('create'),
      update: count('update'),
      replace: count('replace'),
      delete: count('delete'),
      noop: count('no-op'),
    },
    changes: sorted,
    imageDigests,
  };
}

const change = (
  address: string,
  type: string,
  actions: NormalizedChange['actions'],
  labels: Record<string, string>,
): NormalizedChange => ({ address, baseAddress: address, type, actions, labels, keyAttributes: {} });

const nodeFs: SimulatorFs = {
  mkdir: (p, o) => fsPromises.mkdir(p, o),
  readFile: (p, e) => fsPromises.readFile(p, e),
  writeFile: (p, d, o) => fsPromises.writeFile(p, d, o),
  rename: (a, b) => fsPromises.rename(a, b),
  rm: (p, o) => fsPromises.rm(p, o),
  readdir: (p) => fsPromises.readdir(p),
};

/**
 * The deterministic simulated target (TERRAFORM_EXECUTION section 8). All state lives in
 * `${dataDir}/simulated/<organizationId>/<environmentId>.json`. Nothing is run, built or contacted.
 *
 * @see docs/specs/TERRAFORM_EXECUTION.md#8-simulated-target
 */
export function createSimulatedAdapter(fs: SimulatorFs = nodeFs): ProvisionerAdapter {
  const fileOf = (ctx: AdapterContext, environmentId = ctx.environmentId): string =>
    statePath(ctx.dataDir, ctx.organizationId, environmentId);

  /**
   * Takes a fault of `point` and, when one was taken, writes the updated counters (creating a state file with
   * no resources if there is none) before returning it.
   */
  async function faultAt(
    ctx: AdapterContext,
    cfg: SimConfig,
    point: SimulatorFault['point'],
    applies?: (fault: SimulatorFault) => boolean,
  ): Promise<{ fault: SimulatorFault | null; state: SimState | null }> {
    const file = fileOf(ctx);
    const state = await readState(fs, file);
    const counters = { ...(state?.faultCounters ?? {}) };
    const fault = takeFault(cfg.faults, counters, point, applies);
    if (fault === null) return { fault, state };
    const next: SimState = {
      ...(state ?? EMPTY_STATE),
      resources: state?.resources ?? [],
      faultCounters: counters,
    };
    await writeState(fs, file, next);
    return { fault, state: next };
  }

  /** Throws for a taken fault that simply fails or hangs. */
  async function raise(fault: SimulatorFault, ctx: AdapterContext): Promise<never> {
    if (fault.mode === 'hang') return hang(ctx.signal);
    throw faultError(fault);
  }

  return {
    kind: 'simulated',

    checkAvailability: () => Promise.resolve({ status: 'available', reason: null }),

    imageExists: (ref: ImageRef) =>
      Promise.resolve(/^sha256:[0-9a-f]{64}$/.test(ref.digest) && /^sim\.invalid\//.test(ref.ref)),

    async prepare(input, ctx) {
      const cfg = configOf(input.target);
      const { ir } = input.candidate;
      const { commitSha, repositoryId } = input.source;

      const needed = ir.moduleInstances
        // The simulator's modules carry no image markers (their inputs are empty), so every component
        // instance gets an image; the module id tells a database from a service.
        .flatMap((m) =>
          m.component === null
            ? []
            : [
                {
                  component: m.component,
                  kind: m.moduleId.includes('postgres') ? ('postgres' as const) : ('container' as const),
                  inputs: m.inputs,
                },
              ],
        )
        .sort((a, b) => compareCodePoints(a.component, b.component));
      const images = needed.map((n) => {
        const buildKey = simulatorBuildKey({
          targetId: input.target.id,
          repositoryId,
          commitSha,
          component: n.component,
          kind: n.kind,
          inputs: n.inputs,
        });
        const existing = input.existingImages.find((e) => e.buildKey === buildKey);
        const digest = existing?.digest ?? imageDigest(commitSha, n.component, buildKey);
        return {
          component: n.component,
          kind: n.kind,
          buildKey,
          ref: existing?.ref ?? `sim.invalid/${dnsLabel(n.component)}@${digest}`,
          digest,
          reused: existing !== undefined,
        };
      });

      const building = images.filter((i) => !i.reused).map((i) => i.component);
      if (building.length > 0) {
        const { fault } = await faultAt(
          ctx,
          cfg,
          'build',
          (f) => f.component === undefined || building.includes(f.component),
        );
        if (fault !== null) await raise(fault, ctx);
        for (let i = 0; i < building.length; i += 1) await wait(ctx, cfg.delays.buildMs);
      }

      await wait(ctx, cfg.delays.planMs);
      const planned = await faultAt(ctx, cfg, 'plan');
      const extra = planned.fault?.mode === 'unexpected_resource';
      if (planned.fault !== null && !extra) await raise(planned.fault, ctx);

      const state = planned.state ?? (await readState(fs, fileOf(ctx)));
      const changes: NormalizedChange[] = [];
      const inIr = new Set<string>();
      for (const r of ir.resources) {
        inIr.add(r.address);
        const stored =
          input.action === 'update' && state?.resources.some((s) => s.address === r.address) === true;
        changes.push(change(r.address, r.type, stored ? 'no-op' : 'create', labelsFor(ir, r.component)));
      }
      // `plan unexpected_resource` (TERRAFORM_EXECUTION section 8): one resource the IR does not know.
      if (extra)
        changes.push(change('sim_unexpected.extra', 'sim_unexpected', 'create', labelsFor(ir, null)));
      if (input.action === 'update') {
        for (const s of state?.resources ?? []) {
          if (!inIr.has(s.address)) changes.push(change(s.address, s.type, 'delete', s.labels));
        }
      }

      const configDigest = configDigestOf(ir);
      const summary = summaryOf(
        changes,
        configDigest,
        Object.fromEntries(images.map((i) => [i.component, i.digest])),
      );
      return {
        images,
        configDigest,
        artifact: null,
        summary,
        executionPlanDigest: computeExecutionPlanDigest('simulated', summary),
      };
    },

    async apply(input, ctx) {
      const cfg = configOf(input.target);
      const { ir } = input.candidate;
      if (input.expectedConfigDigest !== configDigestOf(ir)) {
        throw new AdapterError(
          'APPROVAL_INVALID_AT_EXECUTION',
          'The configuration differs from the one that was planned.',
        );
      }
      const { fault, state } = await faultAt(ctx, cfg, 'apply');
      if (fault !== null && fault.mode !== 'partial' && fault.mode !== 'unknown') await raise(fault, ctx);

      const resources: SimResource[] = [...ir.resources]
        .sort((a, b) => compareCodePoints(a.address, b.address))
        .map((r) => ({
          address: r.address,
          type: r.type,
          providerId: `sim-${sha256Hex(ctx.environmentId + r.address).slice(0, 12)}`,
          labels: labelsFor(ir, r.component),
        }));
      const keep = fault?.mode === 'partial' ? Math.ceil(resources.length / 2) : resources.length;
      const written: SimResource[] = [];
      for (const resource of resources.slice(0, keep)) {
        await wait(ctx, cfg.delays.applyMsPerResource);
        written.push(resource);
      }

      const next: SimState = {
        resources: written,
        faultCounters: state?.faultCounters ?? {},
        namingPrefix: ir.naming.prefix,
      };
      await writeState(fs, fileOf(ctx), next);
      if (fault?.mode === 'partial') {
        throw new AdapterError(
          'TF_APPLY_FAILED',
          'Simulated apply fault (partial): half of the resources were written.',
        );
      }
      if (fault?.mode === 'unknown') {
        throw new AdapterProcessCrash('Simulated process crash after the apply wrote its state.');
      }
      return { outputs: { endpoints: endpointsOf(next) } };
    },

    async verifyHealth(input, ctx) {
      const cfg = configOf(input.target);
      const components = [...new Set(input.endpoints.map((e) => e.component))].sort(compareCodePoints);
      await wait(ctx, cfg.delays.healthMs);
      const { fault } = await faultAt(
        ctx,
        cfg,
        'health',
        (f) => f.component === undefined || components.includes(f.component),
      );
      if (fault?.mode === 'hang') await hang(ctx.signal);
      const checks = components.map((component) => {
        const down = fault !== null && (fault.component === undefined || fault.component === component);
        return {
          component,
          attempts: 1,
          lastStatus: down ? 503 : 200,
          ok: !down,
          error: down ? 'HTTP 503' : null,
        };
      });
      return { healthy: checks.every((c) => c.ok), checks };
    },

    async planDestroy(input, ctx) {
      const cfg = configOf(input.target);
      await wait(ctx, cfg.delays.planMs);
      const state = await readState(fs, fileOf(ctx, input.environmentId));
      const configDigest = sha256Hex(canonicalJson(input.lastAppliedCandidate?.ir ?? null));
      const changes = (state?.resources ?? []).map((r) => change(r.address, r.type, 'delete', r.labels));
      return { empty: changes.length === 0, artifact: null, summary: summaryOf(changes, configDigest, {}) };
    },

    async destroy(input, ctx) {
      const cfg = configOf(input.target);
      const { fault, state: afterFault } = await faultAt(ctx, cfg, 'destroy');
      if (fault !== null) await raise(fault, ctx);
      const file = fileOf(ctx);
      const state = afterFault ?? (await readState(fs, file));
      if (state === null) return; // nothing was ever applied
      for (let i = 0; i < state.resources.length; i += 1) await wait(ctx, cfg.delays.applyMsPerResource);
      // The file stays, without resources, so the fault counters survive.
      await writeState(fs, file, { ...state, resources: [] });
    },

    async observe(input, ctx) {
      const cfg = configOf(input.target);
      const { fault } = await faultAt(ctx, cfg, 'observe');
      if (fault !== null) await raise(fault, ctx);
      if (input.mode === 'discovery') {
        const all = await listStates(fs, ctx.dataDir);
        return {
          resources: all.flatMap((s) =>
            s.state.resources.map((r) => ({
              address: r.address,
              type: r.type,
              providerId: r.providerId,
              labels: r.labels,
              attributes: {},
              present: true,
            })),
          ),
          endpoints: [],
        };
      }
      const state = await readState(fs, fileOf(ctx, input.environmentId));
      if (state === null) return { resources: [], endpoints: [] };
      return {
        resources: state.resources.map((r) => ({
          address: r.address,
          type: r.type,
          providerId: r.providerId,
          labels: r.labels,
          attributes: {},
          present: true,
        })),
        endpoints: endpointsOf(state),
      };
    },
  };
}
