import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AdapterError } from '../types.js';
import type { ImageRef } from '../types.js';

/**
 * The sidecar of an aws plan: the facts that apply and destroy need from prepare and plan-destroy. Apply and destroy
 * read it instead of the worker's inputs, so a value that the worker passes (an empty image list, a null artifact)
 * never decides what Terraform applies (CF-084 owner rule 3).
 *
 * The file lives in the data folder (`<dataDir>/aws/<org>/<env>/`), mode 0600, and holds digests and references
 * only. No secret value is ever stored here.
 */

export type ApplySidecar = {
  kind: 'apply';
  environmentId: string;
  configDigest: string;
  /** S3 object key of the saved plan (`tfplans/<org>/<env>/<plan>.tfplan`). */
  planKey: string;
  planSha256: string;
  planBytes: number;
  images: ImageRef[];
  /** Secret keys the plan reads. Apply writes an SSM parameter per key; destroy deletes them. */
  secretKeys: string[];
};

export type DestroySidecar = {
  kind: 'destroy';
  environmentId: string;
  planSha256: string;
  planBytes: number;
  /** The destroy plan is saved locally in the same folder under this name. */
  planFile: string;
  secretKeys: string[];
};

export type AwsSidecar = ApplySidecar | DestroySidecar;

export type SidecarLayout = {
  root: string;
  dir: string;
  apply: string;
  destroy: string;
  destroyPlan: string;
};

export function sidecarLayout(dataDir: string, organizationId: string, environmentId: string): SidecarLayout {
  const dir = join(dataDir, 'aws', organizationId, environmentId);
  return {
    root: join(dataDir, 'aws'),
    dir,
    apply: join(dir, 'apply.sidecar.json'),
    destroy: join(dir, 'destroy.sidecar.json'),
    destroyPlan: join(dir, 'destroy.tfplan'),
  };
}

export async function writeSidecar(file: string, value: AwsSidecar): Promise<void> {
  await mkdir(join(file, '..'), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, file);
}

/** Reads and validates a sidecar. Null when the file does not exist. A malformed file is an error, never a guess. */
export async function readSidecar(file: string, kind: AwsSidecar['kind']): Promise<AwsSidecar | null> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const value = parseSidecar(text);
  if (value.kind !== kind)
    throw new AdapterError('TF_PLAN_STALE', 'The saved plan record has the wrong kind.');
  return value;
}

export async function removeSidecars(layout: SidecarLayout): Promise<void> {
  await rm(layout.apply, { force: true });
  await rm(layout.destroy, { force: true });
  await rm(layout.destroyPlan, { force: true });
}

function parseSidecar(text: string): AwsSidecar {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new AdapterError(
      'TF_PLAN_STALE',
      'The saved plan record is not valid JSON. Prepare the plan again.',
    );
  }
  if (typeof raw !== 'object' || raw === null)
    throw new AdapterError('TF_PLAN_STALE', 'The saved plan record is not valid.');
  const r = raw as Record<string, unknown>;
  const str = (k: string): string => {
    if (typeof r[k] !== 'string')
      throw new AdapterError('TF_PLAN_STALE', `The saved plan record lacks ${k}.`);
    return r[k];
  };
  const num = (k: string): number => {
    if (typeof r[k] !== 'number' || !Number.isInteger(r[k]))
      throw new AdapterError('TF_PLAN_STALE', `The saved plan record lacks ${k}.`);
    return r[k];
  };
  const keys =
    Array.isArray(r.secretKeys) && r.secretKeys.every((k) => typeof k === 'string') ? r.secretKeys : null;
  if (keys === null) throw new AdapterError('TF_PLAN_STALE', 'The saved plan record lacks secretKeys.');
  const sha = str('planSha256');
  if (!/^[0-9a-f]{64}$/.test(sha))
    throw new AdapterError('TF_PLAN_STALE', 'The saved plan digest is not valid.');
  if (r.kind === 'apply') {
    if (!Array.isArray(r.images))
      throw new AdapterError('TF_PLAN_STALE', 'The saved plan record lacks images.');
    return {
      kind: 'apply',
      environmentId: str('environmentId'),
      configDigest: str('configDigest'),
      planKey: str('planKey'),
      planSha256: sha,
      planBytes: num('planBytes'),
      images: r.images as ImageRef[],
      secretKeys: keys,
    };
  }
  if (r.kind === 'destroy') {
    return {
      kind: 'destroy',
      environmentId: str('environmentId'),
      planSha256: sha,
      planBytes: num('planBytes'),
      planFile: str('planFile'),
      secretKeys: keys,
    };
  }
  throw new AdapterError('TF_PLAN_STALE', 'The saved plan record has an unknown kind.');
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}
