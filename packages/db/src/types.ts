import type { PrismaClient, Prisma } from './generated/prisma/client.js';
import type { AiUsageRepository } from './repositories/global/ai-usage.js';
import type { EventCursorsRepository } from './repositories/global/event-cursors.js';
import type { GithubInstallationsLookupRepository } from './repositories/global/github-installations-lookup.js';
import type { InboundWebhooksRepository } from './repositories/global/inbound-webhooks.js';
import type { OrganizationsRepository } from './repositories/global/organizations.js';
import type { ApiKeysLookupRepository } from './repositories/global/api-keys-lookup.js';
import type { InvitationsLookupRepository } from './repositories/global/invitations-lookup.js';
import type { SessionsRepository } from './repositories/global/sessions.js';
import type { UsersRepository } from './repositories/global/users.js';
import type { WebhookDispatchRepository } from './repositories/global/webhook-dispatch.js';
import type { WebhooksRepository } from './repositories/tenant/webhooks.js';
import type { ApiKeysRepository } from './repositories/tenant/api-keys.js';
import type { AuditRepository } from './repositories/tenant/audit.js';
import type { IdempotencyRepository } from './repositories/tenant/idempotency.js';
import type { InvitationsRepository } from './repositories/tenant/invitations.js';
import type { MembershipsRepository } from './repositories/tenant/memberships.js';
import type { AiRequestsRepository } from './repositories/tenant/ai-requests.js';
import type { AiDiagnosesRepository } from './repositories/tenant/ai-diagnoses.js';
import type { AiProposalsRepository } from './repositories/tenant/ai-proposals.js';
import type { OrgPoliciesRepository } from './repositories/tenant/org-policies.js';
import type { SecretsRepository } from './repositories/tenant/secrets.js';
import type { GithubInstallationsTenantRepository } from './repositories/tenant/github-installations.js';
import type { ProjectsRepository } from './repositories/tenant/projects.js';
import type { AnalysesRepository } from './repositories/tenant/analyses.js';
import type { RepositorySnapshotsRepository } from './repositories/tenant/repository-snapshots.js';
import type { ExecutionPlansRepository } from './repositories/tenant/execution-plans.js';
import type { ArtifactsRepository } from './repositories/tenant/artifacts.js';
import type { ComponentOverridesRepository } from './repositories/tenant/component-overrides.js';
import type { DomainEventsRepository } from './repositories/tenant/domain-events.js';
import type { ResourcesRepository } from './repositories/tenant/resources.js';
import type { SpecRevisionsRepository } from './repositories/tenant/spec-revisions.js';
import type { SpecsRepository } from './repositories/tenant/specs.js';
import type { ApprovalsRepository } from './repositories/tenant/approvals.js';
import type { OperationAttemptsRepository } from './repositories/tenant/operation-attempts.js';
import type { OperationLogsRepository } from './repositories/tenant/operation-logs.js';
import type { OperationsRepository } from './repositories/tenant/operations.js';
import type { PlansRepository } from './repositories/tenant/plans.js';
import type { EnvironmentsRepository } from './repositories/tenant/environments.js';
import type { RepositoriesRepository } from './repositories/tenant/repositories.js';
import type { TargetsRepository } from './repositories/tenant/targets.js';

/**
 * The database client type. Only the type is exposed: the generated `PrismaClient` class and the
 * `Prisma` namespace are not re-exported from the package (ADR-0005).
 *
 * @see docs/architecture/adr/ADR-0005-multi-tenancy.md
 */
export type DbClient = PrismaClient;

/** What repositories run against: the pool client or an interactive transaction client. */
export type Client = Prisma.TransactionClient;

export type {
  ApiKey as ApiKeyRow,
  Analysis as AnalysisRow,
  RepositorySnapshot as RepositorySnapshotRow,
  Approval as ApprovalRow,
  ComponentOverrides as ComponentOverridesRow,
  DomainEvent as DomainEventRow,
  EnvironmentSpecRecord as SpecRow,
  ExecutionPlan as ExecutionPlanRow,
  Artifact as ArtifactRow,
  Resource as ResourceRow,
  SpecRevision as SpecRevisionRow,
  AiDiagnosis as AiDiagnosisRow,
  AiProposal as AiProposalRow,
  AiRequest as AiRequestRow,
  AuditEvent as AuditEventRow,
  DeploymentTarget as TargetRow,
  Environment as EnvironmentRow,
  EventCursor as EventCursorRow,
  GithubInstallation as GithubInstallationRow,
  IdempotencyRecord as IdempotencyRecordRow,
  InboundWebhookDelivery as InboundWebhookDeliveryRow,
  Invitation as InvitationRow,
  Membership as MembershipRow,
  Operation as OperationRow,
  OperationAttempt as OperationAttemptRow,
  OperationLogLine as OperationLogLineRow,
  OrgPolicy as OrgPolicyRow,
  Plan as PlanRow,
  Project as ProjectRow,
  Repository as RepositoryRow,
  Organization as OrganizationRow,
  Secret as SecretRow,
  Session as SessionRow,
  User as UserRow,
  WebhookDelivery as WebhookDeliveryRow,
  WebhookSubscription as WebhookSubscriptionRow,
} from './generated/prisma/client.js';

/** Repositories that are not scoped to one organization. Keep this list short (ADR-0005). */
export type GlobalRepositories = {
  users: UsersRepository;
  sessions: SessionsRepository;
  organizations: OrganizationsRepository;
  inboundWebhooks: InboundWebhooksRepository;
  githubInstallations: GithubInstallationsLookupRepository;
  invitationsLookup: InvitationsLookupRepository;
  apiKeysLookup: ApiKeysLookupRepository;
  eventCursors: EventCursorsRepository;
  aiUsage: AiUsageRepository;
  webhookDispatch: WebhookDispatchRepository;
};

/** Repositories bound to one organization by `forOrg`. No method takes an `organizationId`. */
export type TenantRepositories = {
  memberships: MembershipsRepository;
  invitations: InvitationsRepository;
  apiKeys: ApiKeysRepository;
  orgPolicies: OrgPoliciesRepository;
  audit: AuditRepository;
  idempotency: IdempotencyRepository;
  targets: TargetsRepository;
  secrets: SecretsRepository;
  repositories: RepositoriesRepository;
  environments: EnvironmentsRepository;
  plans: PlansRepository;
  executionPlans: ExecutionPlansRepository;
  artifacts: ArtifactsRepository;
  approvals: ApprovalsRepository;
  operations: OperationsRepository;
  operationAttempts: OperationAttemptsRepository;
  operationLogs: OperationLogsRepository;
  specs: SpecsRepository;
  specRevisions: SpecRevisionsRepository;
  analyses: AnalysesRepository;
  snapshots: RepositorySnapshotsRepository;
  componentOverrides: ComponentOverridesRepository;
  resources: ResourcesRepository;
  domainEvents: DomainEventsRepository;
  githubInstallations: GithubInstallationsTenantRepository;
  projects: ProjectsRepository;
  aiRequests: AiRequestsRepository;
  aiProposals: AiProposalsRepository;
  aiDiagnoses: AiDiagnosesRepository;
  webhooks: WebhooksRepository;
};
