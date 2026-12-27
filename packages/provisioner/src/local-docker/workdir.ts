import { createHash } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { canonicalJson, sha256Hex } from '@cloudforge/core';
import { compareCodePoints } from '../sort.js';
import type { ImageRef } from '../types.js';

/**
 * On-disk layout of the local_docker adapter, and the files it writes. Everything below `CF_DATA_DIR`:
 *
 *   local-docker/env/<org>/<env>/state/terraform.tfstate   state (0600, directory 0700)
 *   local-docker/env/<org>/<env>/plan/tfplan               the saved plan (0600, directory 0700)
 *   local-docker/env/<org>/<env>/plan/plan.json            the sidecar: digests and images of that plan
 *   local-docker/work/<random>/                            one workdir per call, removed in a finally block
 *   local-docker/plugin-cache/                             the provider plugin cache
 *
 * The saved plan and the state hold secret values. They are confidential artifacts with no retention job yet.
 */

/** The digest every destroy plan uses for images: a constant with no secret shape. */
export const PLACEHOLDER_DIGEST = `sha256:${'0'.repeat(64)}`;
/** The value every destroy plan uses for each secret: a constant that is not a secret. */
export const PLACEHOLDER_SECRET = 'cf-destroy-placeholder';

/** The module directory under `infra/modules/local-docker` for each module id. */
export const MODULE_DIRS: Readonly<Record<string, string>> = {
  'ld-network': 'network',
  'ld-container-service': 'container-service',
  'ld-postgres': 'postgres',
};

export type Layout = {
  root: string;
  /** The environment's directory: its state and its saved plan. */
  envRoot: string;
  stateDir: string;
  stateFile: string;
  planDir: string;
  planFile: string;
  sidecarFile: string;
  workRoot: string;
  pluginCache: string;
};

export function layoutOf(dataDir: string, organizationId: string, environmentId: string): Layout {
  const root = join(dataDir, 'local-docker');
  const envRoot = join(root, 'env', organizationId, environmentId);
  const stateDir = join(envRoot, 'state');
  const planDir = join(envRoot, 'plan');
  return {
    root,
    envRoot,
    stateDir,
    stateFile: join(stateDir, 'terraform.tfstate'),
    planDir,
    planFile: join(planDir, 'tfplan'),
    sidecarFile: join(planDir, 'plan.json'),
    workRoot: join(root, 'work'),
    pluginCache: join(root, 'plugin-cache'),
  };
}

/** The sidecar written next to a saved plan. It holds digests and image digests, never secret values. */
export const SidecarSchema = z.strictObject({
  kind: z.enum(['apply', 'destroy']),
  configDigest: z.string().regex(/^[0-9a-f]{64}$/),
  secretsDigest: z.string().regex(/^[0-9a-f]{64}$/),
  planSha256: z.string().regex(/^[0-9a-f]{64}$/),
  planBytes: z.number().int().nonnegative(),
  images: z.array(
    z.strictObject({
      component: z.string(),
      kind: z.enum(['container', 'postgres']),
      buildKey: z.string(),
      ref: z.string(),
      digest: z.string(),
    }),
  ),
});
export type Sidecar = z.infer<typeof SidecarSchema>;

/** Creates a directory and sets its mode, also when it existed. */
export async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700);
}

/** A fresh workdir with an empty `.home` (HOME for the child). The caller removes it. */
export async function makeWorkdir(layout: Layout): Promise<string> {
  await ensureDir(layout.workRoot);
  // Terraform refuses a plugin cache directory that does not exist.
  await ensureDir(layout.pluginCache);
  const dir = await mkdtemp(join(layout.workRoot, 'run-'));
  await chmod(dir, 0o700);
  await ensureDir(join(dir, '.home'));
  return dir;
}

export async function removeDir(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}

/** Writes the generated files, mode 0600. They hold no secret value, but they are not published either. */
export async function writeConfig(dir: string, files: Record<string, string>): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    await writeFile(join(dir, name), text, { mode: 0o600 });
  }
}

/** Copies the three module sources into `<dir>/modules/<moduleId>`, the paths the generated config names. */
export async function copyModules(modulesDir: string, dir: string): Promise<void> {
  for (const [moduleId, folder] of Object.entries(MODULE_DIRS)) {
    await cp(join(modulesDir, folder), join(dir, 'modules', moduleId), { recursive: true });
  }
}

export async function copyLock(lockFile: string, dir: string): Promise<void> {
  await cp(lockFile, join(dir, '.terraform.lock.hcl'));
}

/** Secret values as the JSON the plan reads from `TF_VAR_cf_secrets`, keys in code-point order. */
export function secretsJsonOf(values: Record<string, string>): string {
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(values).sort(compareCodePoints)) sorted[key] = values[key] ?? '';
  return JSON.stringify(sorted);
}

/** SHA-256 over the sorted secret map. A change in any value changes the digest; the values are not stored. */
export function secretsDigest(values: Record<string, string>): string {
  const entries = Object.keys(values)
    .sort(compareCodePoints)
    .map((key): [string, string] => [key, values[key] ?? '']);
  return sha256Hex(canonicalJson(entries));
}

/** The constant values a destroy plan uses for every secret key the candidate names. */
export function placeholderSecrets(keys: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of keys) out[key] = PLACEHOLDER_SECRET;
  return out;
}

/** The constant image digests a destroy plan uses, one per component. */
export function placeholderImages(
  components: readonly { component: string; kind: ImageRef['kind'] }[],
): ImageRef[] {
  return components.map((c) => ({
    component: c.component,
    kind: c.kind,
    buildKey: 'placeholder',
    ref: 'placeholder',
    digest: PLACEHOLDER_DIGEST,
  }));
}

/** Copies a file with a new mode. Used to take the saved plan into a fresh workdir. */
export async function copyWithMode(from: string, to: string, mode: number): Promise<void> {
  await writeFile(to, await readFile(from), { mode });
  await chmod(to, mode);
}

export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The ids of the Docker containers and networks that the Terraform state records. An empty set when there is no
 * state file. `null` when the file exists but cannot be read as a state: the caller must then remove nothing,
 * because it cannot tell tracked objects from untracked ones. Only ids are read; no attribute value leaves this
 * function.
 */
export async function trackedDockerIds(layout: Layout): Promise<Set<string> | null> {
  if (!(await exists(layout.stateFile))) return new Set();
  try {
    const parsed = JSON.parse(await readFile(layout.stateFile, 'utf8')) as {
      resources?: { type?: unknown; instances?: { attributes?: { id?: unknown } }[] }[];
    };
    const ids = new Set<string>();
    for (const resource of parsed.resources ?? []) {
      if (resource.type !== 'docker_container' && resource.type !== 'docker_network') continue;
      for (const instance of resource.instances ?? []) {
        const id = instance.attributes?.id;
        if (typeof id === 'string' && id !== '') ids.add(id);
      }
    }
    return ids;
  } catch {
    return null;
  }
}

/**
 * Stores the saved plan and its sidecar. Each file is written to a temporary name and then renamed, so a
 * reader never sees half a file.
 */
export async function savePlan(
  layout: Layout,
  planSource: string,
  base: Omit<Sidecar, 'planSha256' | 'planBytes'>,
): Promise<Sidecar> {
  await ensureDir(layout.planDir);
  const bytes = await readFile(planSource);
  const sidecar: Sidecar = {
    ...base,
    planSha256: createHash('sha256').update(bytes).digest('hex'),
    planBytes: bytes.length,
  };
  const tmpPlan = `${layout.planFile}.tmp`;
  await writeFile(tmpPlan, bytes, { mode: 0o600 });
  await rename(tmpPlan, layout.planFile);
  await chmod(layout.planFile, 0o600);
  const tmpSidecar = `${layout.sidecarFile}.tmp`;
  await writeFile(tmpSidecar, `${JSON.stringify(sidecar)}\n`, { mode: 0o600 });
  await rename(tmpSidecar, layout.sidecarFile);
  await chmod(layout.sidecarFile, 0o600);
  return sidecar;
}

/** Whether the file's bytes still have the SHA-256 that `savePlan` recorded. */
export async function hasPlanDigest(file: string, planSha256: string): Promise<boolean> {
  return (
    createHash('sha256')
      .update(await readFile(file))
      .digest('hex') === planSha256
  );
}

/** The sidecar of the saved plan, or null when there is none or it does not parse. */
export async function readSidecar(layout: Layout): Promise<Sidecar | null> {
  if (!(await exists(layout.sidecarFile))) return null;
  try {
    return SidecarSchema.parse(JSON.parse(await readFile(layout.sidecarFile, 'utf8')));
  } catch {
    return null;
  }
}

export async function removePlan(layout: Layout): Promise<void> {
  await rm(layout.planDir, { recursive: true, force: true });
}
