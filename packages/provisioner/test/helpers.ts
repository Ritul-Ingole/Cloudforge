import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MODULE_CATALOG, compile, pricingFor } from '@cloudforge/compiler';
import type { Candidate } from '@cloudforge/compiler';
import { DEFAULT_ORG_POLICY, TargetConfigSchema } from '@cloudforge/contracts';
import type { SimulatorFault } from '@cloudforge/contracts';
import { createFakeClock } from '@cloudforge/core';
import { normalizeSpec, parseSpecYaml } from '@cloudforge/spec';
import { afterEach } from 'vitest';
import type { AdapterContext, ProvisionerTarget } from '../src/index.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');

export const ORG = '0193f6a2-0000-7000-8000-000000000001';
export const ENV = '0193f6a2-0000-7000-8000-0000000000e1';
export const COMMIT = 'b'.repeat(40);

/** The selected candidate of `fixtures/specs/notes-sim.yaml`, compiled for the simulated target. */
export function notesSimCandidate(action: 'create' | 'update' = 'create'): Candidate {
  const parsed = parseSpecYaml(readFileSync(path.join(REPO_ROOT, 'fixtures/specs/notes-sim.yaml'), 'utf8'));
  if (!parsed.ok) throw new Error(`notes-sim is invalid: ${JSON.stringify(parsed.issues)}`);
  const spec = normalizeSpec(parsed.spec);
  const result = compile({
    organizationId: ORG,
    environment: { id: ENV, name: 'notes-preview' },
    action,
    spec,
    specDigest: 'a'.repeat(64),
    commitSha: COMMIT,
    target: {
      id: '0193f6a2-0000-7000-8000-0000000000f1',
      name: spec.target,
      kind: 'simulated',
      enabled: true,
      configVersion: 1,
      config: TargetConfigSchema.parse({ kind: 'simulated' }),
    },
    orgPolicy: { version: 1, settings: DEFAULT_ORG_POLICY },
    availableSecretNames: [],
    repositoryTrustedForBuild: true,
    requestedProfile: 'minimal-cost',
    catalog: MODULE_CATALOG,
    pricing: pricingFor('simulated', spec.region),
  });
  if (!result.ok) throw new Error(`compile failed: ${JSON.stringify(result.issues)}`);
  return result.document.selected;
}

/** A simulated target. Delays are zero unless given; faults only when given. */
export function simTarget(
  o: {
    delays?: Partial<{ buildMs: number; planMs: number; applyMsPerResource: number; healthMs: number }>;
    faults?: SimulatorFault[];
  } = {},
): ProvisionerTarget {
  return {
    id: '0193f6a2-0000-7000-8000-0000000000f1',
    name: 'sim',
    kind: 'simulated',
    enabled: true,
    liveEnabled: false,
    config: TargetConfigSchema.parse({
      kind: 'simulated',
      delays: { buildMs: 0, planMs: 0, applyMsPerResource: 0, healthMs: 0, ...o.delays },
      faults: o.faults ?? [],
    }),
  };
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

export function tempDataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cf-sim-'));
  dirs.push(dir);
  return dir;
}

export const START = '2027-06-01T00:00:00.000Z';

export function makeCtx(dataDir: string, over: Partial<AdapterContext> = {}) {
  const clock = createFakeClock(START);
  const abort = new AbortController();
  const ctx: AdapterContext = {
    organizationId: ORG,
    environmentId: ENV,
    operationId: '0193f6a2-0000-7000-8000-0000000000c1',
    attempt: 1,
    signal: abort.signal,
    isCancelRequested: () => false,
    log: () => Promise.resolve(),
    clock,
    dataDir,
    ...over,
  };
  return { ctx, clock, abort };
}
