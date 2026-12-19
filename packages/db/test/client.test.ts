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
const lifecycleDir = readdirSync(migrationsDir).find((name) => /^\d{14}_lifecycle$/.test(name));
const lifecycleMigration = readFileSync(
  path.join(migrationsDir, lifecycleDir ?? 'missing', 'migration.sql'),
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

// DATA_MODEL.md section 5: model name -> table name.
const PART_3_MODELS: Record<string, string> = {
  Environment: 'environments',
  Plan: 'plans',
  ExecutionPlan: 'execution_plans',
  Approval: 'approvals',
  Operation: 'operations',
  OperationAttempt: 'operation_attempts',
  OperationLogLine: 'operation_log_lines',
  Resource: 'resources',
  Artifact: 'artifacts',
  DomainEvent: 'domain_events',
  OutboxMessage: 'outbox_messages',
  IdempotencyRecord: 'idempotency_records',
  WebhookSubscription: 'webhook_subscriptions',
  WebhookDelivery: 'webhook_deliveries',
  EventCursor: 'event_cursors',
  AiRequest: 'ai_requests',
  AiProposal: 'ai_proposals',
  AiDiagnosis: 'ai_diagnoses',
};
const PART_3_ENUMS = [
  'EnvironmentStatus',
  'DeleteReason',
  'PlanStatus',
  'PlanAction',
  'ExecutionPlanStatus',
  'ApprovalStatus',
  'OperationType',
  'OperationStatus',
  'FailureClass',
  'AttemptOutcome',
  'LogLevel',
  'ResourceStatus',
  'ArtifactKind',
  'IdempotencyStatus',
  'WebhookSubscriptionStatus',
  'WebhookDeliveryStatus',
  'AiFeature',
  'AiRequestStatus',
  'AiProposalStatus',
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
  it('exports exactly the documented API and never the raw Prisma client', () => {
    expect(Object.keys(db).sort()).toEqual([
      'ADVISORY_LOCK_IDS',
      'LEASE_SECONDS',
      'LeaseLostError',
      'NIL_ORG_ID',
      'OUTBOX_TOPIC_OPERATIONS',
      'OrgPolicySettingsSchema',
      'PLACEHOLDER_TREE_DIGEST',
      'REAP_GRACE_SECONDS',
      'RETENTION_BATCH_SIZE',
      'RETENTION_CURSOR',
      'RETENTION_RULES',
      'SLOW_RETRY_AFTER_ATTEMPTS',
      'SLOW_RETRY_SECONDS',
      'acquireOperationLease',
      'appendAudit',
      'claimDueRetries',
      'claimExpiredLeases',
      'claimOutboxBatch',
      'claimStuckQueuedOperations',
      'createDb',
      'createLogWriter',
      'createPgListener',
      'createPrismaClient',
      'createSecretBox',
      'databaseNow',
      'disconnect',
      'enqueueOutbox',
      'extendLease',
      'fencedUpdateOperation',
      'lastRetentionRun',
      'listDueApprovals',
      'listDueEnvironments',
      'listPlansOpenForApproval',
      'listPlansWithExpiredExecution',
      'listReconcileCandidates',
      'lockOwnerMemberships',
      'lookupOwners',
      'markFailed',
      'markPublished',
      'outboxLagSeconds',
      'recordDomainEvent',
      'recordRetentionRun',
      'repairStaleOperationMutexes',
      'repairStalePlanMutexes',
      'revokeLease',
      'runRetention',
      'touchOperation',
      'tryAcquireAdvisoryLock',
    ]);
    expect(db).not.toHaveProperty('PrismaClient');
    expect(db).not.toHaveProperty('Prisma');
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

  it('declares exactly the part 1, part 2 and part 3 models', () => {
    const models = [...schema.matchAll(/^model (\w+) \{/gm)].map((m) => m[1]);
    expect(models.sort()).toEqual(
      [...Object.keys(PART_1_MODELS), ...Object.keys(PART_2_MODELS), ...Object.keys(PART_3_MODELS)].sort(),
    );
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

describe('schema.prisma (part 3)', () => {
  it.each(Object.entries(PART_3_MODELS))('declares model %s mapped to %s', (model, table) => {
    expect(modelBlock(model)).toContain(`@@map("${table}")`);
  });

  it.each(PART_3_ENUMS)('declares enum %s', (name) => {
    expect(schema).toMatch(new RegExp(`^enum ${name} \\{`, 'm'));
  });

  it('adds the documented back-relations to Organization', () => {
    const org = modelBlock('Organization');
    for (const field of ['Operation[]', 'WebhookSubscription[]', 'AiRequest[]']) expect(org).toContain(field);
  });

  it('adds the documented back-relations to part-2 models', () => {
    expect(modelBlock('DeploymentTarget')).toContain('Environment[]');
    expect(modelBlock('Project')).toContain('Environment[]');
    expect(modelBlock('Project')).toContain('AiProposal[]');
    expect(modelBlock('EnvironmentSpecRecord')).toContain('Environment[]');
    expect(modelBlock('SpecRevision')).toContain('Plan[]');
  });

  it.each([
    'Plan',
    'ExecutionPlan',
    'Approval',
    'OperationAttempt',
    'Resource',
    'WebhookDelivery',
    'AiProposal',
  ])('relates %s to its parent with a composite tenant foreign key', (model) => {
    expect(modelBlock(model)).toContain('fields: [organizationId,');
    expect(modelBlock(model)).toContain('references: [organizationId, id]');
  });

  it.each(['DomainEvent', 'OutboxMessage'])('%s uses a bigserial seq primary key', (model) => {
    expect(modelBlock(model)).toMatch(/seq\s+BigInt\s+@id @default\(autoincrement\(\)\)/);
  });

  it('keeps active_operation_id and open_plan_id as plain columns without foreign keys', () => {
    const env = modelBlock('Environment');
    expect(env).toMatch(/activeOperationId\s+String\?/);
    expect(env).toMatch(/openPlanId\s+String\?/);
    expect(env).not.toContain('fields: [activeOperationId');
    expect(env).not.toContain('fields: [openPlanId');
  });

  it('makes environment names unique per organization through nameKey', () => {
    expect(modelBlock('Environment')).toContain('@@unique([organizationId, nameKey])');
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

describe('lifecycle migration', () => {
  it('exists and sorts after the sources_specs migration', () => {
    expect(lifecycleDir).toBeDefined();
    expect(sourcesSpecsDir).toBeDefined();
    expect((lifecycleDir ?? '').localeCompare(sourcesSpecsDir ?? '')).toBeGreaterThan(0);
  });

  it('creates every part-3 table', () => {
    for (const table of Object.values(PART_3_MODELS)) {
      expect(lifecycleMigration).toContain(`CREATE TABLE "${table}"`);
    }
  });

  it('uses BIGSERIAL for domain_events and outbox_messages seq', () => {
    const domain = /CREATE TABLE "domain_events" \([\s\S]*?\n\);/.exec(lifecycleMigration)?.[0] ?? '';
    const outbox = /CREATE TABLE "outbox_messages" \([\s\S]*?\n\);/.exec(lifecycleMigration)?.[0] ?? '';
    expect(domain).toContain('"seq" BIGSERIAL NOT NULL');
    expect(outbox).toContain('"seq" BIGSERIAL NOT NULL');
  });

  it('contains the CF-012 check constraints', () => {
    for (const name of [
      'environments_ttl_check',
      'environments_name_check',
      'plans_profile_check',
      'plans_cost_status_check',
      'operations_attempts_check',
    ]) {
      expect(lifecycleMigration).toContain(name);
    }
    expect(lifecycleMigration).toContain('ttl_hours BETWEEN 1 AND 168');
  });

  it('contains the domain event immutability and NOTIFY triggers', () => {
    expect(lifecycleMigration).toContain('domain_events_no_update BEFORE UPDATE ON domain_events');
    expect(lifecycleMigration).toContain('EXECUTE FUNCTION cf_prevent_update()');
    expect(lifecycleMigration).toContain('domain_events_notify AFTER INSERT ON domain_events');
    expect(lifecycleMigration).toContain("pg_notify('cf_events'");
  });

  it('sends only seq, organizationId and environmentId in the notification', () => {
    const fn = /cf_notify_domain_event\(\)[\s\S]*?END \$\$;/.exec(lifecycleMigration)?.[0] ?? '';
    expect(fn).toContain("'seq', NEW.seq");
    expect(fn).toContain("'organizationId', NEW.organization_id");
    expect(fn).toContain("'environmentId', NEW.environment_id");
    expect(fn).not.toContain('NEW.data');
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
