import type { Role } from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import type { DbClient } from '@cloudforge/db';

// Public dev values only (no real account, role or bucket).
const awsTargetConfig = {
  kind: 'aws',
  accountId: '123456789012',
  region: 'ap-south-1',
  allowedRegions: ['ap-south-1'],
  provisionerRoleArn: 'arn:aws:iam::123456789012:role/cf-provisioner',
  executionRoleArn: 'arn:aws:iam::123456789012:role/cf-execution',
  codebuildProjectName: 'cf-build',
  clusterArn: 'arn:aws:ecs:ap-south-1:123456789012:cluster/cf',
  vpcId: 'vpc-0123456789abcdef0',
  subnetIds: ['subnet-0123456789abcdef0', 'subnet-0fedcba9876543210'],
  ecrRepositoryUri: '123456789012.dkr.ecr.ap-south-1.amazonaws.com/cf',
  stateBucket: 'cf-state-bucket',
  artifactsBucket: 'cf-artifacts-bucket',
  ssmPrefix: '/cloudforge',
  ingressCidrs: ['203.0.113.7/32'],
  allowPublicInternet: false,
  logRetentionDays: 3,
  maxConcurrentApplies: 1,
};

/**
 * Data factories. Each one inserts a valid row and returns the identifiers tests need. Later tasks
 * add factories for the tables they introduce.
 */
export const factories = {
  async user(
    db: DbClient,
    o: Partial<{ email: string; displayName: string; isDevUser: boolean }> = {},
  ): Promise<{ id: string }> {
    const id = newId();
    await db.user.create({
      data: {
        id,
        email: o.email ?? `user-${id}@test.local`,
        displayName: o.displayName ?? 'Test User',
        isDevUser: o.isDevUser ?? false,
      },
    });
    return { id };
  },

  async organization(
    db: DbClient,
    o: Partial<{ slug: string; name: string }> = {},
  ): Promise<{ id: string; slug: string }> {
    const id = newId();
    // The slug check is ^[a-z][a-z0-9-]{1,38}[a-z0-9]$; the tail of a UUID is lowercase hex.
    const slug = o.slug ?? `org-${id.slice(-12)}`;
    await db.organization.create({ data: { id, slug, name: o.name ?? 'Test Organization' } });
    return { id, slug };
  },

  async membership(db: DbClient, o: { organizationId: string; userId: string; role: Role }): Promise<void> {
    await db.membership.create({
      data: { organizationId: o.organizationId, userId: o.userId, role: o.role },
    });
  },

  /** An enabled `simulated` target. Pass `kind: 'aws'` with `liveEnabled` for a live-enabled AWS target. */
  async target(
    db: DbClient,
    o: {
      organizationId: string;
      name?: string;
      kind?: 'simulated' | 'aws';
      liveEnabled?: boolean;
      enabled?: boolean;
    },
  ): Promise<{ id: string; name: string }> {
    const id = newId();
    const name = o.name ?? 'sim';
    const kind = o.kind ?? 'simulated';
    await db.deploymentTarget.create({
      data: {
        id,
        organizationId: o.organizationId,
        name,
        kind,
        config: kind === 'aws' ? awsTargetConfig : { kind: 'simulated', faults: [] },
        enabled: o.enabled ?? true,
        liveEnabled: o.liveEnabled ?? false,
      },
    });
    return { id, name };
  },

  /** An active approval for a plan (the plan gets an execution plan if it has none). */
  async approval(
    db: DbClient,
    o: { organizationId: string; planId: string },
  ): Promise<{ id: string; executionPlanId: string }> {
    const plan = await db.plan.findUniqueOrThrow({ where: { id: o.planId } });
    let executionPlanId = plan.executionPlanId;
    if (executionPlanId === null) {
      executionPlanId = newId();
      await db.executionPlan.create({
        data: {
          id: executionPlanId,
          organizationId: o.organizationId,
          planId: o.planId,
          operationId: newId(),
          status: 'accepted',
          targetKind: 'simulated',
          executionPlanDigest: 'b'.repeat(64),
          changeSummary: {},
          conformance: {},
          policyResult: {},
          imageDigests: {},
          expiresAt: new Date('2099-01-01T00:00:00Z'),
        },
      });
      await db.plan.update({ where: { id: o.planId }, data: { executionPlanId } });
    }
    const id = newId();
    await db.approval.create({
      data: {
        id,
        organizationId: o.organizationId,
        planId: o.planId,
        executionPlanId,
        status: 'active',
        binding: {},
        bindingDigest: 'c'.repeat(64),
        costCeilingUsdPerHour: '1',
        expiresAt: new Date('2099-01-01T00:00:00Z'),
      },
    });
    return { id, executionPlanId };
  },
  /** A snapshot of a repository at a commit, with the placeholder digest unless `treeDigest` is given. */
  async snapshot(
    db: DbClient,
    o: { organizationId: string; repositoryId: string; commitSha?: string; treeDigest?: string },
  ): Promise<{ id: string; commitSha: string }> {
    const id = newId();
    const commitSha = o.commitSha ?? id.replaceAll('-', '').padEnd(40, 'a').slice(0, 40);
    await db.repositorySnapshot.create({
      data: {
        id,
        organizationId: o.organizationId,
        repositoryId: o.repositoryId,
        commitSha,
        refType: 'branch',
        refName: 'main',
        fileCount: 0,
        totalBytes: 0,
        treeDigest: o.treeDigest ?? '0'.repeat(64),
      },
    });
    return { id, commitSha };
  },

  /** An analysis row (with a snapshot) for a project. Test data only. */
  async analysis(
    db: DbClient,
    o: {
      organizationId: string;
      projectId: string;
      repositoryId: string;
      status?: 'queued' | 'running' | 'succeeded' | 'unsupported' | 'failed';
      operationId?: string;
    },
  ): Promise<{ id: string; snapshotId: string }> {
    const snapshot = await factories.snapshot(db, o);
    const id = newId();
    await db.analysis.create({
      data: {
        id,
        organizationId: o.organizationId,
        projectId: o.projectId,
        snapshotId: snapshot.id,
        operationId: o.operationId ?? null,
        status: o.status ?? 'queued',
        analyzerVersion: '1.0.0',
      },
    });
    return { id, snapshotId: snapshot.id };
  },
};
