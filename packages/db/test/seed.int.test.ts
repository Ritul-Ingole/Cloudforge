import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import { afterAll, describe, expect, it } from 'vitest';
import {
  SEED_ORGS,
  SEED_TARGET_CONFIGS,
  assertLocalDatabaseUrl,
  formatSummary,
  seedDatabase,
} from '../prisma/seed.js';
import { createDb } from '../src/index.js';
import type { Db } from '../src/index.js';
import { createTestDatabase } from './helpers/test-db.js';

const root = path.resolve(import.meta.dirname, '../../..');
const tsxCli = createRequire(path.join(root, 'package.json')).resolve('tsx/cli');
const seedScript = path.join(root, 'packages/db/prisma/seed.ts');
const resetScript = path.join(root, 'scripts/db-reset.mjs');

const [td, tdCli] = await Promise.all([createTestDatabase(), createTestDatabase()]);
const db = createDb({ url: td.url, poolSize: 2 });
const dbCli = createDb({ url: tdCli.url, poolSize: 2 });
const scratch = mkdtempSync(path.join(os.tmpdir(), 'cf015-'));

afterAll(async () => {
  await Promise.all([db.close(), dbCli.close()]);
  await Promise.all([td.drop(), tdCli.drop()]);
  rmSync(scratch, { recursive: true, force: true });
});

const COUNT_SQL = `SELECT (SELECT count(*)::int FROM organizations) AS organizations,
                          (SELECT count(*)::int FROM users) AS users,
                          (SELECT count(*)::int FROM memberships) AS memberships,
                          (SELECT count(*)::int FROM deployment_targets) AS targets,
                          (SELECT count(*)::int FROM org_policies) AS policies`;

async function counts(handle: Db) {
  const rows = await handle.raw.query<Record<string, number>>(COUNT_SQL, []);
  return rows[0];
}

const EXPECTED_COUNTS = { organizations: 2, users: 5, memberships: 5, targets: 3, policies: 2 };

describe('seedDatabase', () => {
  it('creates exactly the DATA_MODEL section 9 data on an empty database', async () => {
    const result = await seedDatabase(db);
    expect(result.rows).toHaveLength(17);
    expect(result.rows.every((row) => row.status === 'created')).toBe(true);
    expect(await counts(db)).toEqual(EXPECTED_COUNTS);
  });

  it('seeds the documented roles', async () => {
    const rows = await db.raw.query<{ slug: string; email: string; role: string }>(
      `SELECT o.slug, u.email, m.role::text AS role
         FROM memberships m JOIN organizations o ON o.id = m.organization_id JOIN users u ON u.id = m.user_id
        ORDER BY o.slug, u.email`,
      [],
    );
    expect(rows.map((r) => `${r.slug} ${r.email} ${r.role}`)).toEqual([
      'acme alice@acme.test owner',
      'acme bob@acme.test admin',
      'acme carol@acme.test developer',
      'acme dave@acme.test viewer',
      'globex eve@globex.test owner',
    ]);
    const orgs = await db.raw.query<{ slug: string; name: string }>(
      'SELECT slug, name FROM organizations ORDER BY slug',
      [],
    );
    expect(orgs).toEqual([
      { slug: 'acme', name: 'Acme Demo' },
      { slug: 'globex', name: 'Globex Test' },
    ]);
  });

  it('uses only synthetic .test emails and dev users', async () => {
    const users = await db.raw.query<{
      email: string | null;
      is_dev_user: boolean;
      github_user_id: string | null;
    }>('SELECT email, is_dev_user, github_user_id FROM users ORDER BY email', []);
    expect(users).toHaveLength(5);
    for (const user of users) {
      expect(user.email).toMatch(/^[a-z]+@(acme|globex)\.test$/);
      expect(user.email?.endsWith('.test')).toBe(true);
      expect(user.is_dev_user).toBe(true);
      expect(user.github_user_id).toBeNull();
    }
    for (const org of SEED_ORGS)
      for (const member of org.members) expect(member.email.endsWith('.test')).toBe(true);
  });

  it('seeds the targets with the documented configs', async () => {
    const rows = await db.raw.query<{
      slug: string;
      name: string;
      kind: string;
      config: unknown;
      enabled: boolean;
      live_enabled: boolean;
      config_version: number;
    }>(
      `SELECT o.slug, t.name, t.kind::text AS kind, t.config, t.enabled, t.live_enabled, t.config_version
         FROM deployment_targets t JOIN organizations o ON o.id = t.organization_id ORDER BY o.slug, t.name`,
      [],
    );
    expect(rows.map((r) => `${r.slug}/${r.name} ${r.kind}`)).toEqual([
      'acme/local local_docker',
      'acme/sim simulated',
      'globex/sim simulated',
    ]);
    expect(rows[0]?.config).toEqual({ kind: 'local_docker', maxConcurrentApplies: 2 });
    expect(rows[1]?.config).toEqual({
      kind: 'simulated',
      delays: { buildMs: 200, planMs: 100, applyMsPerResource: 100, healthMs: 100 },
      faults: [],
    });
    expect(rows[2]?.config).toEqual(rows[1]?.config);
    expect(rows[0]?.config).toEqual(SEED_TARGET_CONFIGS.local);
    expect(rows[1]?.config).toEqual(SEED_TARGET_CONFIGS.sim);
    for (const row of rows)
      expect(row).toMatchObject({ enabled: true, live_enabled: false, config_version: 1 });
  });

  it('seeds the default policy at version 1 for both organizations', async () => {
    const rows = await db.raw.query<{ slug: string; version: number; settings: unknown }>(
      'SELECT o.slug, p.version, p.settings FROM org_policies p JOIN organizations o ON o.id = p.organization_id ORDER BY o.slug',
      [],
    );
    expect(rows.map((r) => [r.slug, r.version])).toEqual([
      ['acme', 1],
      ['globex', 1],
    ]);
    for (const row of rows) expect(row.settings).toEqual(DEFAULT_ORG_POLICY);
  });

  it('creates nothing on a second run and keeps every id', async () => {
    const ids = () =>
      db.raw.query<{ id: string }>(
        `SELECT id::text FROM (SELECT id FROM organizations UNION ALL SELECT id FROM users UNION ALL SELECT id FROM deployment_targets) t ORDER BY id`,
        [],
      );
    const before = await ids();
    const result = await seedDatabase(db);
    expect(result.rows).toHaveLength(17);
    expect(result.rows.every((row) => row.status === 'exists')).toBe(true);
    expect(await counts(db)).toEqual(EXPECTED_COUNTS);
    expect(await ids()).toEqual(before);
  });

  it('never overwrites existing rows', async () => {
    const acme = await db.global.organizations.findBySlug('acme');
    const org = db.forOrg(acme?.id ?? '');
    const bob = await db.global.users.findByEmail('bob@acme.test');
    await db.global.users.update(bob?.id ?? '', { displayName: 'Robert (edited)' });
    await org.memberships.updateRole(bob?.id ?? '', 'viewer');
    const sim = await org.targets.getByName('sim');
    await org.targets.update(sim?.id ?? '', { enabled: false, config: { kind: 'simulated', edited: true } });

    await seedDatabase(db);

    expect((await db.global.users.findByEmail('bob@acme.test'))?.displayName).toBe('Robert (edited)');
    expect((await org.memberships.get(bob?.id ?? ''))?.role).toBe('viewer');
    expect(await org.targets.getByName('sim')).toMatchObject({
      enabled: false,
      config: { kind: 'simulated', edited: true },
    });
  });

  it('recreates only what is missing', async () => {
    const acme = await db.global.organizations.findBySlug('acme');
    const org = db.forOrg(acme?.id ?? '');
    const dave = await db.global.users.findByEmail('dave@acme.test');
    expect(await org.memberships.remove(dave?.id ?? '')).toBe(true);
    await db.raw.query(
      'DELETE FROM deployment_targets WHERE name = $1 AND organization_id = $2::uuid RETURNING id',
      ['local', acme?.id ?? ''],
    );

    const result = await seedDatabase(db);
    expect(
      result.rows.filter((row) => row.status === 'created').map((row) => `${row.entity} ${row.key}`),
    ).toEqual(['membership acme/dave@acme.test (viewer)', 'target acme/local']);
    expect(await counts(db)).toEqual(EXPECTED_COUNTS);
  });

  it('with --demo connects fixture demo-notes to acme and creates project notes, once', async () => {
    const first = await seedDatabase(db, { demo: true });
    expect(first.notices).toEqual([]);
    expect(first.rows.filter((r) => r.status === 'created').map((r) => `${r.entity} ${r.key}`)).toEqual([
      'repository acme/demo-notes',
      'project acme/notes',
    ]);
    expect(await counts(db)).toEqual(EXPECTED_COUNTS);
    const again = await seedDatabase(db, { demo: true });
    expect(again.rows.filter((r) => r.status === 'created')).toEqual([]);
    expect(await td.db.repository.count()).toBe(1);
    expect(await td.db.project.count()).toBe(1);
    expect((await seedDatabase(db)).notices).toEqual([]);
  });

  it('rolls everything back when one step fails', async () => {
    const failing: Db = {
      ...dbCli,
      withTransaction: (fn, opts) =>
        dbCli.withTransaction(
          (tx) =>
            fn({
              ...tx,
              global: {
                ...tx.global,
                users: {
                  ...tx.global.users,
                  create: (input) =>
                    input.email === 'eve@globex.test'
                      ? Promise.reject(new Error('injected failure'))
                      : tx.global.users.create(input),
                },
              },
            }),
          opts,
        ),
    };
    await expect(seedDatabase(failing)).rejects.toThrow('injected failure');
    expect(await counts(dbCli)).toEqual({
      organizations: 0,
      users: 0,
      memberships: 0,
      targets: 0,
      policies: 0,
    });
  });
});

describe('seed summary', () => {
  it('marks each row as created or exists and totals them', () => {
    const created = formatSummary({
      rows: [
        { entity: 'organization', key: 'acme', status: 'created' },
        { entity: 'user', key: 'alice@acme.test', status: 'exists' },
      ],
      notices: ['a notice for the reader'],
    });
    expect(created).toMatch(/organization\s+acme\s+created\n/);
    expect(created).toMatch(/user\s+alice@acme\.test\s+exists\n/);
    expect(created).toContain('2 rows: 1 created, 1 exist');
    expect(created).toContain('a notice for the reader');
  });
});

describe('seed command-line host guard', () => {
  it.each([
    'postgresql://u:p@localhost:5432/cloudforge',
    'postgresql://u:p@127.0.0.1:5432/x',
    'postgresql://u:p@[::1]:5432/x',
  ])('allows %s', (url) => {
    expect(() => {
      assertLocalDatabaseUrl(url);
    }).not.toThrow();
  });

  it.each([
    'postgresql://u:p@example.invalid:5432/cloudforge',
    'postgresql://u:p@10.0.0.5/x',
    'postgresql://u:p@localhost.evil.com/x',
  ])('refuses %s', (url) => {
    expect(() => {
      assertLocalDatabaseUrl(url);
    }).toThrow(/only localhost, 127\.0\.0\.1 and ::1/);
  });

  it('refuses a value that is not a URL without echoing it', () => {
    expect(() => {
      assertLocalDatabaseUrl('nope-with-secret');
    }).toThrow(/not a valid URL/);
    expect(() => {
      assertLocalDatabaseUrl('nope-with-secret');
    }).not.toThrow(/with-secret/);
  });
});

function runSeedCli(env: Record<string, string>, args: string[] = []) {
  return spawnSync(process.execPath, [tsxCli, seedScript, ...args], { env, encoding: 'utf8', cwd: root });
}

describe('seed command line', () => {
  it('seeds the database named by DATABASE_URL and reports created, then exists', () => {
    const first = runSeedCli({ DATABASE_URL: tdCli.url });
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('17 rows: 17 created, 0 exist');
    const second = runSeedCli({ DATABASE_URL: tdCli.url }, ['--', '--demo']);
    expect(second.status).toBe(0);
    expect(second.stdout).toContain('19 rows: 2 created, 17 exist');
    expect(second.stdout).not.toContain('requires CF-031');
    const third = runSeedCli({ DATABASE_URL: tdCli.url }, ['--', '--demo']);
    expect(third.status).toBe(0);
    expect(third.stdout).toContain('19 rows: 0 created, 19 exist');
  });

  it('refuses a non-local host before connecting', () => {
    const result = runSeedCli({ DATABASE_URL: 'postgresql://u:topsecretpw@example.invalid:5432/cloudforge' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Refusing to seed host "example.invalid"');
    expect(result.stderr).not.toContain('topsecretpw');
    expect(result.stdout).toBe('');
  });
});

// ---- scripts/db-reset.mjs: every refusal must happen before anything is spawned or connected ----

const preload = path.join(scratch, 'trace-preload.mjs');
writeFileSync(
  preload,
  `import cp from 'node:child_process';
import net from 'node:net';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const trace = (what) => appendFileSync(process.env.CF_TRACE_FILE, what + '\\n');
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  const original = cp[name];
  cp[name] = function (...args) { trace('child_process.' + name); return original.apply(this, args); };
}
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) { trace('net.connect'); return connect.apply(this, args); };
syncBuiltinESMExports();
`,
);

let runNumber = 0;
function traced(nodeArgs: string[], env: Record<string, string>) {
  runNumber += 1;
  const traceFile = path.join(scratch, `trace-${String(runNumber)}.log`);
  const result = spawnSync(process.execPath, ['--import', preload, ...nodeArgs], {
    env: { ...env, CF_TRACE_FILE: traceFile },
    encoding: 'utf8',
    cwd: root,
  });
  const trace = existsSync(traceFile) ? readFileSync(traceFile, 'utf8').split('\n').filter(Boolean) : [];
  return { ...result, trace };
}

// Port 1 has no server: even if a guard were broken, nothing could be reset.
const LOCAL_CLOUDFORGE = 'postgresql://u:topsecretpw@localhost:1/cloudforge';

describe('trace hook', () => {
  it('records child processes and network connections, so an empty trace is meaningful', () => {
    const probe = path.join(scratch, 'probe.mjs');
    writeFileSync(
      probe,
      `import { spawnSync } from 'node:child_process';
import net from 'node:net';
spawnSync(process.execPath, ['-v']);
const socket = net.connect({ port: 1, host: '127.0.0.1' });
socket.on('error', () => {});
socket.on('close', () => {});
`,
    );
    const result = traced([probe], {});
    expect(result.trace).toContain('child_process.spawnSync');
    expect(result.trace).toContain('net.connect');
  });
});

describe('scripts/db-reset.mjs refusals', () => {
  it('exits 2 without --yes, even for a valid local URL, and starts nothing', () => {
    const result = traced([resetScript], { DATABASE_URL: LOCAL_CLOUDFORGE });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--yes');
    expect(result.stdout).toBe('');
    expect(result.trace).toEqual([]);
  });

  it.each([
    ['postgresql://u:topsecretpw@example.invalid:5432/cloudforge', 'example.invalid'],
    ['postgresql://u:topsecretpw@10.0.0.5:5432/cloudforge', '10.0.0.5'],
    ['postgresql://u:topsecretpw@localhost.evil.com:5432/cloudforge', 'localhost.evil.com'],
    ['postgresql://u:topsecretpw@0.0.0.0:5432/cloudforge', '0.0.0.0'],
  ])('refuses the remote host in %s and starts nothing', (url, host) => {
    const result = traced([resetScript, '--yes'], { DATABASE_URL: url });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`refusing to reset host "${host}"`);
    expect(result.stderr).not.toContain('topsecretpw');
    expect(result.stdout).toBe('');
    expect(result.trace).toEqual([]);
  });

  it.each([
    'postgres',
    'cloudforge_test_template',
    'cloudforge_test_0123abcd',
    'template1',
    'Cloudforge',
    'cloudforge2',
    '',
  ])('refuses the local database "%s" and starts nothing', (name) => {
    const result = traced([resetScript, '--yes'], {
      DATABASE_URL: `postgresql://u:topsecretpw@localhost:1/${name}`,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('only "cloudforge" may be reset');
    expect(result.stderr).not.toContain('topsecretpw');
    expect(result.trace).toEqual([]);
  });

  it.each(['host=example.invalid', 'hostaddr=10.0.0.5', 'service=prod'])(
    'refuses a localhost URL that overrides the server with ?%s',
    (query) => {
      const result = traced([resetScript, '--yes'], { DATABASE_URL: `${LOCAL_CLOUDFORGE}?${query}` });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('refusing a DATABASE_URL with the');
      expect(result.trace).toEqual([]);
    },
  );

  it.each(['mysql://u:topsecretpw@localhost:1/cloudforge', 'not a url topsecretpw'])(
    'refuses the unusable value %j',
    (value) => {
      const result = traced([resetScript, '--yes'], { DATABASE_URL: value });
      expect(result.status).toBe(1);
      expect(result.stderr).not.toContain('topsecretpw');
      expect(result.trace).toEqual([]);
    },
  );

  it('finds --yes after a literal -- that pnpm may pass through', () => {
    const result = traced([resetScript, '--', '--yes'], {
      DATABASE_URL: 'postgresql://u:p@example.invalid:5432/cloudforge',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('refusing to reset host "example.invalid"');
    expect(result.trace).toEqual([]);
  });
});
