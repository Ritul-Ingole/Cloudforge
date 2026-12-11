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

  it('declares no model outside part 1', () => {
    const models = [...schema.matchAll(/^model (\w+) \{/gm)].map((m) => m[1]);
    expect(models.sort()).toEqual(Object.keys(PART_1_MODELS).sort());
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
