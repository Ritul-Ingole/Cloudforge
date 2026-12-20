import { readFileSync } from 'node:fs';
import path from 'node:path';
import { MODULE_CATALOG, compile, pricingFor } from '@cloudforge/compiler';
import type { Candidate } from '@cloudforge/compiler';
import { DEFAULT_ORG_POLICY, LocalDockerTargetConfigSchema } from '@cloudforge/contracts';
import { normalizeSpec, parseSpecYaml } from '@cloudforge/spec';
import type { GenerateInput, ImageRef, ProvisionerTarget } from '../../src/index.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');

export const ORG = '0193f6a2-0000-7000-8000-000000000001';
export const ENV = '0193f6a2-0000-7000-8000-0000000000e1';

export const TARGET: ProvisionerTarget = {
  id: '0193f6a2-0000-7000-8000-0000000000f1',
  name: 'local',
  kind: 'local_docker',
  config: LocalDockerTargetConfigSchema.parse({ kind: 'local_docker' }),
  enabled: true,
  liveEnabled: false,
};

export const PATHS = { stateFile: '/cf-data/terraform/state/terraform.tfstate', modulesDir: './modules' };

const digest = (c: string): string => `sha256:${c.repeat(64)}`;

/** One image per build or Postgres component of notes-local. The digests are fake; they only need the right shape. */
export const IMAGES: ImageRef[] = [
  { component: 'api', kind: 'container', buildKey: 'k-api', ref: 'cloudforge/api', digest: digest('1') },
  { component: 'web', kind: 'container', buildKey: 'k-web', ref: 'cloudforge/web', digest: digest('2') },
  { component: 'db', kind: 'postgres', buildKey: 'k-db', ref: 'postgres', digest: digest('3') },
];

/** The notes-local fixture compiled for a local_docker target. */
export function notesLocalCandidate(): Candidate {
  const parsed = parseSpecYaml(readFileSync(path.join(REPO_ROOT, 'fixtures/specs/notes-local.yaml'), 'utf8'));
  if (!parsed.ok) throw new Error(`notes-local is invalid: ${JSON.stringify(parsed.issues)}`);
  const spec = normalizeSpec(parsed.spec);
  const result = compile({
    organizationId: ORG,
    environment: { id: ENV, name: 'notes-preview' },
    action: 'create',
    spec,
    specDigest: 'a'.repeat(64),
    commitSha: 'b'.repeat(40),
    target: {
      id: TARGET.id,
      name: spec.target,
      kind: 'local_docker',
      enabled: true,
      configVersion: 1,
      config: TARGET.config,
    },
    orgPolicy: { version: 1, settings: DEFAULT_ORG_POLICY },
    availableSecretNames: [],
    repositoryTrustedForBuild: true,
    requestedProfile: 'minimal-cost',
    catalog: MODULE_CATALOG,
    pricing: pricingFor('local_docker', spec.region),
  });
  if (!result.ok) throw new Error(`compile failed: ${JSON.stringify(result.issues)}`);
  return result.document.selected;
}

/** Template text placed in an environment value, to test escaping end to end. */
export const HOSTILE_ENV = {
  HOSTILE_FILE: '${file("/etc/passwd")}',
  HOSTILE_DIRECTIVE: '%{if true}x%{endif}',
} as const;

/** notes-local, with the api component's environment set to hostile template text. */
export function hostileCandidate(): Candidate {
  const candidate = structuredClone(notesLocalCandidate());
  const api = candidate.ir.moduleInstances.find((instance) => instance.instance === 'api');
  if (api === undefined) throw new Error('fixture has no api instance');
  api.inputs.environment = { ...HOSTILE_ENV };
  return candidate;
}

export function input(candidate: Candidate, over: Partial<GenerateInput> = {}): GenerateInput {
  return { candidate, target: TARGET, images: IMAGES, paths: PATHS, ...over };
}
