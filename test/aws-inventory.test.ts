import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RegionReport } from '@cloudforge/provisioner';
import {
  databaseLabelOf,
  parseArgs,
  runAwsInventory,
  type InventoryDeps,
  type InventorySettings,
} from '../scripts/aws-inventory.js';

/** CF-085 CLI: options, allowlist guards, exit codes, and the database label. No AWS or database is contacted. */

const ALLOWED = '123456789012';
const settings: InventorySettings = {
  allowedAccountIds: [ALLOWED],
  allowedRegions: ['ap-south-1'],
  databaseLabel: 'localhost:5432/cloudforge',
  databaseUrl: 'postgresql://u:p@localhost:5432/cloudforge',
  databasePoolSize: 5,
};

const clean = (region: string): RegionReport => ({
  region,
  cluster: { name: 'cloudforge-sandbox', exists: false },
  bootstrap: [],
  bootstrapUntaggedRules: [],
  resources: [],
  environments: [],
  orphans: [],
  untaggedRules: [],
  runningTasks: [],
  failures: [],
});

function deps(over: Partial<InventoryDeps> = {}): InventoryDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    accountOf: vi.fn((region: string) => {
      calls.push(`account ${region}`);
      return Promise.resolve(ALLOWED);
    }),
    listEnvironments: vi.fn(() => {
      calls.push('environments');
      return Promise.resolve([]);
    }),
    sweep: vi.fn((region: string) => {
      calls.push(`sweep ${region}`);
      return Promise.resolve(clean(region));
    }),
    now: () => new Date('2030-06-01T00:00:00Z'),
    close: () => Promise.resolve(),
    ...over,
  };
}

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
}

describe('CF-085 CLI options', () => {
  it('accepts --profile, --json and --checklist, and rejects anything else', () => {
    expect(parseArgs(['--profile', 'owner', '--json'])).toEqual({
      profile: 'owner',
      json: true,
      checklist: false,
    });
    expect(parseArgs(['--checklist'])).toEqual({ profile: null, json: false, checklist: true });
    expect(parseArgs(['--profile'])).toMatch(/needs a name/);
    expect(parseArgs(['--profile', '--json'])).toMatch(/needs a name/);
    expect(parseArgs(['--region', 'us-east-1'])).toMatch(/Unknown option/);
  });

  it('an unknown option exits 2 without contacting AWS', async () => {
    const d = deps();
    const o = io();
    expect(await runAwsInventory(['--delete'], settings, d, o.io)).toBe(2);
    expect(d.calls).toEqual([]);
  });

  it('--checklist prints the checklist and exits 0 without contacting AWS or the database', async () => {
    const d = deps();
    const o = io();
    expect(await runAwsInventory(['--checklist', '--profile', 'owner'], settings, d, o.io)).toBe(0);
    expect(o.out.join('\n')).toContain('pnpm aws:inventory --profile owner');
    expect(d.calls).toEqual([]);
  });
});

describe('CF-085 CLI guards', () => {
  it('an empty account allowlist exits 2 and inspects nothing', async () => {
    const d = deps();
    const o = io();
    expect(await runAwsInventory([], { ...settings, allowedAccountIds: [] }, d, o.io)).toBe(2);
    expect(o.err.join('\n')).toContain('AWS_ALLOWED_ACCOUNT_IDS is not set');
    expect(d.calls).toEqual([]);
  });

  it('a signed-in account outside the allowlist exits 2 and sweeps nothing', async () => {
    const d = deps({ accountOf: () => Promise.resolve('999999999999') });
    const o = io();
    expect(await runAwsInventory([], settings, d, o.io)).toBe(2);
    expect(d.calls.filter((c) => c.startsWith('sweep'))).toEqual([]);
  });

  it('a denied identity query exits 4, never clean', async () => {
    const d = deps({
      accountOf: () => Promise.reject(Object.assign(new Error('expired'), { name: 'ExpiredToken' })),
    });
    const o = io();
    expect(await runAwsInventory([], settings, d, o.io)).toBe(4);
    expect(o.out.join('\n')).not.toContain('clean');
    expect(d.calls.filter((c) => c.startsWith('sweep'))).toEqual([]);
  });

  it('a failed database query exits 4 and sweeps nothing', async () => {
    const d = deps({ listEnvironments: () => Promise.reject(new Error('connection refused')) });
    const o = io();
    expect(await runAwsInventory([], settings, d, o.io)).toBe(4);
    expect(o.err.join('\n')).toContain('connection refused');
    expect(d.calls.filter((c) => c.startsWith('sweep'))).toEqual([]);
  });

  it('an invalid configuration exits 2', async () => {
    const o = io();
    expect(await runAwsInventory([], null, deps(), o.io)).toBe(2);
  });
});

describe('CF-085 CLI results', () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.AWS_PROFILE;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.AWS_PROFILE;
    else process.env.AWS_PROFILE = saved;
  });

  it('a clean sweep exits 0 and says so', async () => {
    const d = deps();
    const o = io();
    expect(await runAwsInventory([], settings, d, o.io)).toBe(0);
    expect(o.out.join('\n')).toContain('Result: clean');
    expect(d.calls).toEqual(['account ap-south-1', 'environments', 'sweep ap-south-1']);
  });

  it('--profile selects the signed-in identity through the default chain', async () => {
    const d = deps();
    await runAwsInventory(['--profile', 'owner'], settings, d, io().io);
    expect(process.env.AWS_PROFILE).toBe('owner');
  });

  it('--json prints the report and the exit code', async () => {
    const d = deps();
    const o = io();
    expect(await runAwsInventory(['--json'], settings, d, o.io)).toBe(0);
    const parsed = JSON.parse(o.out.join('\n')) as { exitCode: number; account: string; regions: unknown[] };
    expect(parsed).toMatchObject({ exitCode: 0, account: ALLOWED });
    expect(parsed.regions).toHaveLength(1);
  });

  it('a finding in the sweep exits 3', async () => {
    const dirty: RegionReport = {
      ...clean('ap-south-1'),
      resources: [{ arn: 'arn:x', type: 'aws_ecs_service', status: 'ACTIVE', environmentId: null }],
    };
    const d = deps({ sweep: () => Promise.resolve(dirty) });
    expect(await runAwsInventory([], settings, d, io().io)).toBe(3);
  });
});

describe('CF-085 database label', () => {
  it('shows host, port and database name, never the user or password', () => {
    const label = databaseLabelOf(
      'postgresql://owner:s3cret-pass@db.example.internal:6543/cloudforge?schema=public',
    );
    expect(label).toBe('db.example.internal:6543/cloudforge');
    expect(label).not.toContain('s3cret');
    expect(label).not.toContain('owner');
  });
});
