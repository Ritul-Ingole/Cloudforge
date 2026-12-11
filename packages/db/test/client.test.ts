import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as db from '../src/index.js';

const packageRoot = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(packageRoot, '../..');
const schema = readFileSync(path.join(packageRoot, 'prisma/schema.prisma'), 'utf8');

const migrationsDir = path.join(packageRoot, 'prisma/migrations');
const identityDir = readdirSync(migrationsDir).find((name) => /^\d{14}_identity$/.test(name));
const migration = readFileSync(path.join(migrationsDir, identityDir ?? 'missing', 'migration.sql'), 'utf8');
const sourcesSpecsDir = readdirSync(migrationsDir).find((name) => /^\d{14}_sources_specs$/.test(name));
const sourcesSpecsMigration = readFileSync(
  path.join(migrationsDir, sourcesSpecsDir ?? 'missing', 'migration.sql'),
  'utf8',
);

/** Text of one `model Name { ... }` block. */
function modelBlock(name: string): string {
  const match = new RegExp(`^model ${name} \\{\\n([\\s\\S]*?)^\\}`, 'm').exec(schema);
  expect(match, `model ${name} should exist`).not.toBeNull();
  return match?.[1] ?? '';
}

// DATA_MODEL.md section 3: model name -> table name.
const PART_1_MODELS: Record<string, string> = {
  User: 'users',
  Session: 'sessions',
  Organization: 'organizations',
  Membership: 'memberships',
  Invitation: 'invitations',
  ApiKey: 'api_keys',
  OrgPolicy: 'org_policies',
  AuditEvent: 'audit_events',
};
const PART_1_ENUMS = ['Role', 'ActorType', 'AuditOutcome'];

// DATA_MODEL.md section 4: model name -> table name.
const PART_2_MODELS: Record<string, string> = {
  DeploymentTarget: 'deployment_targets',
  Secret: 'secrets',
  GithubInstallation: 'github_installations',
  Repository: 'repositories',
  RepositorySnapshot: 'repository_snapshots',
  Project: 'projects',
  Analysis: 'analyses',
  ComponentOverrides: 'component_overrides',
  EnvironmentSpecRecord: 'environment_specs',
  SpecRevision: 'spec_revisions',
  InboundWebhookDelivery: 'inbound_webhook_deliveries',
};
const PART_2_ENUMS = [
  'TargetKind',
  'RepoProvider',
  'RefType',
  'AnalysisStatus',
  'SpecRevisionSource',
  'InboundDeliveryStatus',
];

describe('createPrismaClient', () => {
  it('returns a client with $disconnect without opening a connection', async () => {
    const client = db.createPrismaClient({
      url: 'postgresql://cloudforge:cloudforge@localhost:1/none',
      poolSize: 1,
    });
    expect(typeof client.$disconnect).toBe('function');
    await expect(db.disconnect(client)).resolves.toBeUndefined();
  });

  it('accepts the logQueries option', async () => {
    const client = db.createPrismaClient({
      url: 'postgresql://cloudforge:cloudforge@localhost:1/none',
      poolSize: 2,
      logQueries: true,
    });
    expect(typeof client.$disconnect).toBe('function');
    await db.disconnect(client);
  });
});

describe('package entry', () => {
  it('exports only the factory and disconnect, never the raw Prisma client', () => {
    expect(Object.keys(db).sort()).toEqual(['createPrismaClient', 'disconnect']);
  });
});

describe('schema.prisma (part 1)', () => {
  it('uses the prisma-client generator output and a postgresql datasource without a URL', () => {
    expect(schema).toContain('provider = "prisma-client"');
    expect(schema).toContain('output   = "../src/generated/prisma"');
    expect(schema).toContain('provider = "postgresql"');
    expect(schema).not.toMatch(/^\s*url\s*=/m);
  });

  it.each(Object.entries(PART_1_MODELS))('declares model %s mapped to %s', (model, table) => {
    expect(schema).toMatch(new RegExp(`^model ${model} \\{`, 'm'));
    expect(schema).toContain(`@@map("${table}")`);
  });

  it.each(PART_1_ENUMS)('declares enum %s', (name) => {
    expect(schema).toMatch(new RegExp(`^enum ${name} \\{`, 'm'));
  });

  it('declares exactly the part 1 and part 2 models', () => {
    const models = [...schema.matchAll(/^model (\w+) \{/gm)].map((m) => m[1]);
    expect(models.sort()).toEqual([...Object.keys(PART_1_MODELS), ...Object.keys(PART_2_MODELS)].sort());
  });

  it('adds the four documented back-relations to Organization', () => {
    const org = modelBlock('Organization');
    for (const field of [
      'deploymentTargets   DeploymentTarget[]',
      'secrets             Secret[]',
      'githubInstallations GithubInstallation[]',
      'repositories        Repository[]',
    ]) {
      expect(org).toContain(field);
    }
  });
});

describe('schema.prisma (part 2)', () => {
  it.each(Object.entries(PART_2_MODELS))('declares model %s mapped to %s', (model, table) => {
    expect(modelBlock(model)).toContain(`@@map("${table}")`);
  });

  it.each(PART_2_ENUMS)('declares enum %s', (name) => {
    expect(schema).toMatch(new RegExp(`^enum ${name} \\{`, 'm'));
  });

  it.each([
    'RepositorySnapshot',
    'Project',
    'Analysis',
    'ComponentOverrides',
    'EnvironmentSpecRecord',
    'SpecRevision',
  ])('relates %s to its parent with a composite tenant foreign key', (model) => {
    expect(modelBlock(model)).toContain('fields: [organizationId,');
    expect(modelBlock(model)).toContain('references: [organizationId, id]');
  });

  it.each(Object.keys(PART_2_MODELS).filter((m) => m !== 'InboundWebhookDelivery'))(
    'declares @@unique([organizationId, id]) on %s',
    (model) => {
      expect(modelBlock(model)).toContain('@@unique([organizationId, id])');
    },
  );

  it('makes inbound webhook deliveries unique per provider and delivery id', () => {
    expect(modelBlock('InboundWebhookDelivery')).toContain('@@unique([provider, deliveryId])');
  });
});

describe('identity migration', () => {
  it('exists as a timestamped _identity directory', () => {
    expect(identityDir).toBeDefined();
  });

  it('creates every part-1 table', () => {
    for (const table of Object.values(PART_1_MODELS)) {
      expect(migration).toContain(`CREATE TABLE "${table}"`);
    }
  });

  it('contains the CF-010 raw SQL objects', () => {
    for (const name of [
      'audit_events_no_update',
      'api_keys_scopes_check',
      'organizations_slug_check',
      'cf_prevent_update',
    ]) {
      expect(migration).toContain(name);
    }
    expect(migration).toContain('BEFORE UPDATE ON audit_events');
  });
});

describe('sources_specs migration', () => {
  it('exists as a timestamped _sources_specs directory', () => {
    expect(sourcesSpecsDir).toBeDefined();
  });

  it('is applied after the identity migration', () => {
    expect(identityDir).toBeDefined();
    expect(sourcesSpecsDir).toBeDefined();
    expect((sourcesSpecsDir ?? '').localeCompare(identityDir ?? '')).toBeGreaterThan(0);
  });

  it('creates every part-2 table', () => {
    for (const table of Object.values(PART_2_MODELS)) {
      expect(sourcesSpecsMigration).toContain(`CREATE TABLE "${table}"`);
    }
  });

  it('enforces one delivery per provider and delivery id', () => {
    expect(sourcesSpecsMigration).toContain('inbound_webhook_deliveries_provider_delivery_id_key');
  });

  it('contains the CF-011 raw SQL objects', () => {
    for (const name of [
      'secrets_name_check',
      'projects_slug_check',
      'projects_root_path_check',
      'spec_revisions_no_update',
    ]) {
      expect(sourcesSpecsMigration).toContain(name);
    }
    expect(sourcesSpecsMigration).toContain('BEFORE UPDATE ON spec_revisions');
    expect(sourcesSpecsMigration).toContain('EXECUTE FUNCTION cf_prevent_update()');
  });
});

describe('root package.json scripts', () => {
  const scripts = (
    JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    }
  ).scripts;

  it('defines the db scripts', () => {
    expect(scripts['db:generate']).toBe('pnpm --filter @cloudforge/db exec prisma generate');
    expect(scripts['db:migrate']).toBe('pnpm --filter @cloudforge/db exec prisma migrate deploy');
    expect(scripts['db:migrate:create']).toBe(
      'pnpm --filter @cloudforge/db exec prisma migrate dev --create-only',
    );
  });

  it.each(['typecheck', 'test:unit', 'build'])('%s generates the client first', (name) => {
    expect(scripts[name]?.startsWith('pnpm db:generate && ')).toBe(true);
  });
});
