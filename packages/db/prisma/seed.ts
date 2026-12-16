import { pathToFileURL } from 'node:url';
import { DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import type { Role } from '@cloudforge/contracts';
import { sanitizeText } from '@cloudforge/core';
import { createDb } from '../src/index.js';
import type { Db } from '../src/index.js';

/**
 * Synthetic seed data for local development (DATA_MODEL section 9). Every email ends in `.test`
 * and every user is a dev user.
 *
 * @see docs/specs/DATA_MODEL.md#9-migrations-seeds-and-test-isolation
 */

/** Target configs from the CF-015 contract (TERRAFORM_EXECUTION section 3). */
export const SEED_TARGET_CONFIGS = {
  sim: {
    kind: 'simulated',
    delays: { buildMs: 200, planMs: 100, applyMsPerResource: 100, healthMs: 100 },
    faults: [],
  },
  local: { kind: 'local_docker', maxConcurrentApplies: 2 },
} as const;

type SeedTarget = { name: 'sim' | 'local'; kind: 'simulated' | 'local_docker' };
type SeedOrg = {
  slug: string;
  name: string;
  members: { email: string; displayName: string; role: Role }[];
  targets: SeedTarget[];
};

const SIM: SeedTarget = { name: 'sim', kind: 'simulated' };
const LOCAL: SeedTarget = { name: 'local', kind: 'local_docker' };

export const SEED_ORGS: readonly SeedOrg[] = [
  {
    slug: 'acme',
    name: 'Acme Demo',
    members: [
      { email: 'alice@acme.test', displayName: 'Alice', role: 'owner' },
      { email: 'bob@acme.test', displayName: 'Bob', role: 'admin' },
      { email: 'carol@acme.test', displayName: 'Carol', role: 'developer' },
      { email: 'dave@acme.test', displayName: 'Dave', role: 'viewer' },
    ],
    targets: [SIM, LOCAL],
  },
  {
    slug: 'globex',
    name: 'Globex Test',
    members: [{ email: 'eve@globex.test', displayName: 'Eve', role: 'owner' }],
    targets: [SIM],
  },
];

export type SeedRow = { entity: string; key: string; status: 'created' | 'exists' };
export type SeedResult = { rows: SeedRow[]; notices: string[] };

/**
 * Creates the seed data that is missing and leaves existing rows untouched, so it is safe to run
 * any number of times. Everything happens in one transaction. Runs against any database it is
 * given; the host check belongs to the command-line entry below.
 */
export async function seedDatabase(db: Db, opts: { demo?: boolean } = {}): Promise<SeedResult> {
  const rows: SeedRow[] = [];
  const notices: string[] = [];

  await db.withTransaction(async (tx) => {
    for (const seed of SEED_ORGS) {
      const existingOrg = await tx.global.organizations.findBySlug(seed.slug);
      const org = existingOrg ?? (await tx.global.organizations.create({ slug: seed.slug, name: seed.name }));
      rows.push({
        entity: 'organization',
        key: seed.slug,
        status: existingOrg === null ? 'created' : 'exists',
      });
      const scoped = tx.forOrg(org.id);

      for (const member of seed.members) {
        const existingUser = await tx.global.users.findByEmail(member.email);
        const user =
          existingUser ??
          (await tx.global.users.create({
            email: member.email,
            displayName: member.displayName,
            isDevUser: true,
          }));
        rows.push({
          entity: 'user',
          key: member.email,
          status: existingUser === null ? 'created' : 'exists',
        });

        const existingMembership = await scoped.memberships.get(user.id);
        if (existingMembership === null)
          await scoped.memberships.create({ userId: user.id, role: member.role });
        rows.push({
          entity: 'membership',
          key: `${seed.slug}/${member.email} (${member.role})`,
          status: existingMembership === null ? 'created' : 'exists',
        });
      }

      for (const target of seed.targets) {
        const existingTarget = await scoped.targets.getByName(target.name);
        if (existingTarget === null) {
          await scoped.targets.create({
            name: target.name,
            kind: target.kind,
            config: SEED_TARGET_CONFIGS[target.name],
          });
        }
        rows.push({
          entity: 'target',
          key: `${seed.slug}/${target.name}`,
          status: existingTarget === null ? 'created' : 'exists',
        });
      }

      const existingPolicy = await scoped.orgPolicies.get();
      if (existingPolicy === null) await scoped.orgPolicies.create(DEFAULT_ORG_POLICY);
      rows.push({ entity: 'policy', key: seed.slug, status: existingPolicy === null ? 'created' : 'exists' });
    }
  });

  if (opts.demo === true) await seedDemo(db, rows);
  return { rows, notices };
}

/** The values the repository service uses when it connects a fixture (CF-031), so both agree. */
export const DEMO_FIXTURE = {
  name: 'demo-notes',
  providerRepoId: 'fixture:demo-notes',
  fullName: 'fixtures/demo-notes',
} as const;

/**
 * `--demo`: connects fixture `demo-notes` to `acme` and creates project `notes`. Plain inserts that
 * match what `RepositoryService.connectFixture` writes; existing rows are left untouched.
 */
async function seedDemo(db: Db, rows: SeedRow[]): Promise<void> {
  await db.withTransaction(async (tx) => {
    const acme = await tx.global.organizations.findBySlug('acme');
    if (acme === null) throw new Error('Demo data needs the acme organization');
    const scoped = tx.forOrg(acme.id);
    const alice = await tx.global.users.findByEmail('alice@acme.test');

    const existingRepo = await scoped.repositories.findByProviderRepoId(
      'local_fixture',
      DEMO_FIXTURE.providerRepoId,
    );
    const repo =
      existingRepo ??
      (await scoped.repositories.create({
        provider: 'local_fixture',
        providerRepoId: DEMO_FIXTURE.providerRepoId,
        githubInstallationId: null,
        fullName: DEMO_FIXTURE.fullName,
        defaultBranch: 'main',
        isPrivate: false,
        trustedForBuild: true,
        connectedByUserId: alice?.id ?? null,
      }));
    rows.push({
      entity: 'repository',
      key: `acme/${DEMO_FIXTURE.name}`,
      status: existingRepo === null ? 'created' : 'exists',
    });

    const existingProject = await scoped.projects.getBySlug('notes');
    if (existingProject === null) {
      await scoped.projects.create({
        repositoryId: repo.id,
        name: 'Notes',
        slug: 'notes',
        rootPath: '.',
        createdByUserId: alice?.id ?? null,
      });
    }
    rows.push({
      entity: 'project',
      key: 'acme/notes',
      status: existingProject === null ? 'created' : 'exists',
    });
  });
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** Throws unless the database URL points at this machine. Used only by the command-line entry. */
export function assertLocalDatabaseUrl(url: string): void {
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    throw new Error('DATABASE_URL is not a valid URL');
  }
  if (!LOCAL_HOSTS.has(hostname)) {
    throw new Error(
      `Refusing to seed host "${hostname}": only localhost, 127.0.0.1 and ::1 are allowed (the seed creates dev-login users)`,
    );
  }
}

/** Renders the summary table printed by `pnpm db:seed`. */
export function formatSummary(result: SeedResult): string {
  const width = Math.max(...result.rows.map((row) => row.key.length), 3);
  const entityWidth = Math.max(...result.rows.map((row) => row.entity.length), 6);
  const lines = [`${'entity'.padEnd(entityWidth)}  ${'key'.padEnd(width)}  status`];
  for (const row of result.rows)
    lines.push(`${row.entity.padEnd(entityWidth)}  ${row.key.padEnd(width)}  ${row.status}`);
  const created = result.rows.filter((row) => row.status === 'created').length;
  lines.push(
    '',
    `${String(result.rows.length)} rows: ${String(created)} created, ${String(result.rows.length - created)} exist`,
  );
  for (const notice of result.notices) lines.push(notice);
  return `${lines.join('\n')}\n`;
}

async function main(argv: string[]): Promise<number> {
  // prisma.config.ts already resolves DATABASE_URL (the environment, else the root .env file).
  const { default: prismaConfig } = await import('../prisma.config.js');
  const url = prismaConfig.datasource?.url;
  if (url === undefined) {
    process.stderr.write(
      'DATABASE_URL is not set. Export it or copy .env.example to .env in the repository root.\n',
    );
    return 1;
  }
  try {
    assertLocalDatabaseUrl(url);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Invalid DATABASE_URL'}\n`);
    return 1;
  }
  const db = createDb({ url, poolSize: 2 });
  try {
    const result = await seedDatabase(db, { demo: argv.includes('--demo') });
    process.stdout.write(formatSummary(result));
    return 0;
  } catch (error) {
    process.stderr.write(
      `Seeding failed: ${sanitizeText(error instanceof Error ? error.message : String(error))}\n`,
    );
    return 1;
  } finally {
    await db.close();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
