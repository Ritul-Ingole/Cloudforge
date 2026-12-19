import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { AppError, canonicalJson } from '@cloudforge/core';
import { compareCodePoints } from '../sort.js';
import type { SimulatorFs } from '../types.js';

export type SimResource = {
  address: string;
  type: string;
  providerId: string;
  labels: Record<string, string>;
};

/**
 * `${dataDir}/simulated/<organizationId>/<environmentId>.json`. `namingPrefix` is an addition to the
 * `{ resources, faultCounters }` shape of the task: the adapter has no environment name, and the endpoint
 * host of `observe` is built from the IR naming prefix.
 */
export type SimState = {
  resources: SimResource[];
  faultCounters: Record<string, number>;
  namingPrefix?: string;
};

export const EMPTY_STATE: SimState = { resources: [], faultCounters: {} };

const SEGMENT = /^[A-Za-z0-9-]{1,64}$/;

export function stateDir(dataDir: string): string {
  return path.join(dataDir, 'simulated');
}

/** The state file of one environment. Ids that are not plain identifiers never reach the filesystem path. */
export function statePath(dataDir: string, organizationId: string, environmentId: string): string {
  if (!SEGMENT.test(organizationId) || !SEGMENT.test(environmentId)) {
    throw new AppError('INTERNAL', 'Invalid organization or environment id for the simulator state.');
  }
  return path.join(stateDir(dataDir), organizationId, `${environmentId}.json`);
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isStringMap = (v: unknown): v is Record<string, string> =>
  isObject(v) && Object.values(v).every((x) => typeof x === 'string');

function parseState(text: string): SimState {
  const bad = (): never => {
    throw new AppError('INTERNAL', 'The simulator state file is corrupt.');
  };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return bad();
  }
  if (!isObject(raw) || !Array.isArray(raw['resources']) || !isObject(raw['faultCounters'])) return bad();
  const resources: SimResource[] = [];
  for (const r of raw['resources'] as unknown[]) {
    if (
      !isObject(r) ||
      typeof r['address'] !== 'string' ||
      typeof r['type'] !== 'string' ||
      typeof r['providerId'] !== 'string' ||
      !isStringMap(r['labels'])
    ) {
      return bad();
    }
    resources.push({
      address: r['address'],
      type: r['type'],
      providerId: r['providerId'],
      labels: r['labels'],
    });
  }
  const counters: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw['faultCounters'])) {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) return bad();
    counters[k] = v;
  }
  const prefix = raw['namingPrefix'];
  return {
    resources,
    faultCounters: counters,
    ...(typeof prefix === 'string' ? { namingPrefix: prefix } : {}),
  };
}

const isNotFound = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT';

/** `null` when the file does not exist. */
export async function readState(fs: SimulatorFs, file: string): Promise<SimState | null> {
  try {
    return parseState(await fs.readFile(file, 'utf8'));
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

/**
 * Writes the state atomically: a temporary file in the same directory (mode 0600), then a rename. Directories
 * are created with mode 0700. When the rename fails the temporary file is removed and the old file stays as it
 * was.
 */
export async function writeState(fs: SimulatorFs, file: string, state: SimState): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const sorted: SimState = {
    ...state,
    resources: [...state.resources].sort((a, b) => compareCodePoints(a.address, b.address)),
  };
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(temp, `${canonicalJson(sorted)}\n`, { mode: 0o600, flag: 'wx' });
  try {
    await fs.rename(temp, file);
  } catch (err) {
    await fs.rm(temp, { force: true });
    throw err;
  }
}

/** Every state file, in code-point order of (organization, environment). Used by discovery. */
export async function listStates(
  fs: SimulatorFs,
  dataDir: string,
): Promise<{ organizationId: string; environmentId: string; state: SimState }[]> {
  const root = stateDir(dataDir);
  let orgs: string[];
  try {
    orgs = await fs.readdir(root);
  } catch (err) {
    if (isNotFound(err)) return [];
    throw err;
  }
  const found: { organizationId: string; environmentId: string; state: SimState }[] = [];
  for (const organizationId of [...orgs].sort(compareCodePoints)) {
    if (!SEGMENT.test(organizationId)) continue;
    let files: string[];
    try {
      files = await fs.readdir(path.join(root, organizationId));
    } catch {
      continue; // not a directory
    }
    for (const name of [...files].sort(compareCodePoints)) {
      if (!name.endsWith('.json')) continue; // temporary files end in .tmp
      const environmentId = name.slice(0, -'.json'.length);
      if (!SEGMENT.test(environmentId)) continue;
      const state = await readState(fs, path.join(root, organizationId, name));
      if (state !== null) found.push({ organizationId, environmentId, state });
    }
  }
  return found;
}
