import type {
  AnalysisDto,
  EnvironmentDto,
  OperationDto,
  ProjectDto,
  RepositoryDto,
  SpecDto,
} from '@cloudforge/contracts';
import { DEMO_ANALYSIS } from './fixtures/demo-analysis';
import { ORG, base, uuid } from './settings-fixtures';

export { ORG, base, uuid };

export const PROJECT_ID = uuid(100);
export const REPO_ID = uuid(101);
export const ANALYSIS_ID = uuid(102);
export const OPERATION_ID = uuid(103);

export const FIXTURE_LABEL = 'Local fixture — not connected to GitHub';

export function makeRepository(over: Partial<RepositoryDto> = {}): RepositoryDto {
  return {
    id: REPO_ID,
    provider: 'local_fixture',
    fullName: 'fixtures/demo-notes',
    defaultBranch: 'main',
    isPrivate: false,
    trustedForBuild: true,
    connectionLabel: FIXTURE_LABEL,
    createdAt: '2027-01-05T10:22:31.123Z',
    disconnectedAt: null,
    ...over,
  };
}

export function makeProject(over: Partial<ProjectDto> = {}): ProjectDto {
  return {
    id: PROJECT_ID,
    repositoryId: REPO_ID,
    name: 'Notes',
    slug: 'notes',
    rootPath: '.',
    createdAt: '2027-01-05T10:22:31.123Z',
    archivedAt: null,
    latestAnalysis: { id: ANALYSIS_ID, status: 'succeeded', completedAt: '2027-01-05T10:23:00.000Z' },
    ...over,
  };
}

export function makeAnalysis(over: Partial<AnalysisDto> = {}): AnalysisDto {
  return {
    id: ANALYSIS_ID,
    projectId: PROJECT_ID,
    status: 'succeeded',
    commitSha: '1fb377d0a1b2c3d4e5f60718293a4b5c6d7e8f90',
    refName: 'main',
    analyzerVersion: '1.0.0',
    result: DEMO_ANALYSIS,
    errorCode: null,
    operationId: OPERATION_ID,
    createdAt: '2027-01-05T10:22:40.000Z',
    completedAt: '2027-01-05T10:23:00.000Z',
    ...over,
  };
}

export function makeOperation(over: Partial<OperationDto> = {}): OperationDto {
  return {
    id: OPERATION_ID,
    type: 'analyze',
    status: 'running',
    phase: 'detect',
    environmentId: null,
    projectId: PROJECT_ID,
    planId: null,
    analysisId: ANALYSIS_ID,
    attemptCount: 1,
    maxAttempts: 3,
    nextAttemptAt: null,
    cancelRequestedAt: null,
    failure: null,
    result: null,
    requestedBy: { kind: 'user', id: uuid(1), displayName: 'Alice' },
    reason: null,
    createdAt: '2027-01-05T10:22:40.000Z',
    startedAt: '2027-01-05T10:22:41.000Z',
    finishedAt: null,
    ...over,
  };
}

export function makeEnvironment(n: number, over: Partial<EnvironmentDto> = {}): EnvironmentDto {
  return {
    id: uuid(200 + n),
    projectId: PROJECT_ID,
    name: `env-${String(n)}`,
    status: 'ready',
    statusLabel: 'Ready',
    target: { id: uuid(300), name: 'sim', kind: 'simulated' },
    spec: { id: uuid(301), name: 'notes-spec' },
    ref: { type: 'branch', name: 'main', pullRequestNumber: null },
    currentCommitSha: null,
    latestCommitSha: null,
    updateAvailable: false,
    ttlHours: 24,
    expiresAt: '2027-01-06T10:00:00.000Z',
    extensionCount: 0,
    endpoints: [],
    activeOperationId: null,
    openPlanId: null,
    lastAppliedPlanId: null,
    deleteRequestedAt: null,
    deleteReason: null,
    needsInterventionReason: null,
    cost: null,
    version: 1,
    createdBy: { kind: 'user', id: uuid(1), displayName: 'Alice' },
    createdAt: '2027-01-05T10:00:00.000Z',
    updatedAt: '2027-01-05T10:00:00.000Z',
    deletedAt: null,
    ...over,
  };
}

export function makeSpec(n: number, over: Partial<SpecDto> = {}): SpecDto {
  return {
    id: uuid(400 + n),
    projectId: PROJECT_ID,
    name: `notes-spec-${String(n)}`,
    latestRevision: 1,
    createdAt: '2027-01-05T10:00:00.000Z',
    updatedAt: '2027-01-05T10:00:00.000Z',
    archivedAt: null,
    ...over,
  };
}

export const page = <T,>(items: T[], nextCursor: string | null = null) => ({ items, nextCursor });
