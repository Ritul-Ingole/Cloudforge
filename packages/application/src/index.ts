export type { Actor, ServiceDeps } from './deps.js';
export {
  API_KEY_SCOPE_PERMISSIONS,
  PERMISSIONS,
  ROLE_CONDITIONAL_PERMISSIONS,
  ROLE_PERMISSIONS,
  assertCan,
  can,
} from './domain/authz.js';
export type { AuthzResource, AuthzSubject, Permission, Principal } from './domain/authz.js';
export { createSessionService } from './services/sessions.js';
export type { SessionService, SessionValidation } from './services/sessions.js';
export { createUserService } from './services/users.js';
export type { GithubIdentity, UserService } from './services/users.js';
export { createOrganizationService } from './services/organizations.js';
export type { OrganizationService } from './services/organizations.js';
export { createMemberService } from './services/members.js';
export type { MemberRow, MemberService } from './services/members.js';
export { createInvitationService } from './services/invitations.js';
export type { InvitationService, InvitationView } from './services/invitations.js';
export { actorOf } from './services/audit-actor.js';
export { createApiKeyService, parseApiKey } from './services/api-keys.js';
export type { ApiKeyService } from './services/api-keys.js';
export { createAiBudgetService, aiBudgetError } from './services/ai-budget.js';
export { retryAfterError } from './services/ai-errors.js';
export { createArchitectService, MAX_PROMPT_CHARS } from './services/architect.js';
export type { AiProposalView, ArchitectService } from './services/architect.js';
export { createDiagnosticsService } from './services/diagnostics.js';
export type { AiDiagnosisView, DiagnosticsService } from './services/diagnostics.js';
export type {
  DiagnosticsOutcome,
  DiagnosticsPort,
  DiagnosticsPrepared,
  DiagnosticsRequest,
} from './ports/ai.js';
export type {
  ArchitectOutcome,
  ArchitectPort,
  ArchitectPrepared,
  ArchitectProviderCode,
  ArchitectRequest,
  ArchitectUsage,
} from './ports/ai.js';
export type {
  AiBudgetCheck,
  AiBudgetConfig,
  AiBudgetLimit,
  AiBudgetService,
  AiRequestRecord,
  AiRequestStatus,
} from './services/ai-budget.js';
export { createOrgPolicyService } from './services/org-policy.js';
export type { OrgPolicyService } from './services/org-policy.js';
export { createTargetService } from './services/targets.js';
export type { TargetService, TargetView } from './services/targets.js';
export { createTargetAvailabilityProbe } from './services/target-availability.js';
export type { TargetAvailabilityProbe } from './services/target-availability.js';
export { createSecretService } from './services/secrets.js';
export type { SecretMeta, SecretService } from './services/secrets.js';
export { createGithubWebhookService } from './services/github-webhooks.js';
export type { GithubWebhookResult, GithubWebhookService } from './services/github-webhooks.js';
export {
  DEGRADED_AFTER_FAILURES,
  MAX_RE_DESTROYS,
  classifyObservation,
  decideReconcile,
  hasEnvironmentEdge,
} from './domain/reconcile-decision.js';
export type {
  ObservedRef,
  Observation,
  ReconcileDecision,
  ReconcileDecisionInput,
  ReconcileReason,
} from './domain/reconcile-decision.js';
export { createReconcileRequestService } from './services/reconcile-requests.js';
export type { ReconcileRequestService } from './services/reconcile-requests.js';
export { createEnvironmentIntentService } from './services/environment-intents.js';
export type {
  EnvironmentIntentService,
  IntentActor,
  RequestDeleteInput,
  RequestDeleteResult,
} from './services/environment-intents.js';
export type { EnvironmentIntents } from './ports/environment-intents.js';
export { createGithubInstallationService } from './services/github-installations.js';
export type {
  GithubInstallationService,
  InstallErrorCode,
  InstallOutcome,
} from './services/github-installations.js';
export { createRepositoryService } from './services/repositories.js';
export type { RepositoryService } from './services/repositories.js';
export { createProjectService, slugFromName } from './services/projects.js';
export type { ProjectService } from './services/projects.js';
export type { CandidateRepo, RefInfo, RepoProviderPort } from './ports/repo-provider.js';
export { STATUS_LABELS } from './domain/labels.js';
export {
  APPROVAL_TRANSITIONS,
  ENVIRONMENT_TRANSITIONS,
  OPERATION_MAX_ATTEMPTS,
  OPERATION_TRANSITIONS,
  PLAN_TRANSITIONS,
  assertTransition,
} from './domain/state-machines.js';
export { backoffSeconds, classifyFailure } from './domain/failures.js';
export { createOperationService } from './services/operations.js';
export type { OperationService } from './services/operations.js';
export { createTransitionService } from './services/transitions.js';
export type {
  EnvironmentPatch,
  EventSpec,
  NewOperation,
  OperationFailure,
  PlanPatch,
  Trace,
  TransitionService,
} from './services/transitions.js';
export { onOperationTerminal } from './services/intents.js';
export type { AnalysisToolsPort } from './ports/analysis-tools.js';
export { assembleCompileInput, buildCompileInput, specDigestOf } from './services/compile-context.js';
export type { CompileParts } from './services/compile-context.js';
export {
  costStatusOf,
  createEnvironmentService,
  decimalText,
  principalRef,
} from './services/environments.js';
export type { EnvironmentService, EnvironmentView } from './services/environments.js';
export { createPlanService, infeasibleCode, rejectionOf } from './services/plans.js';
export type { OperationView, PlanService, PlanView } from './services/plans.js';
export { createAnalysisRunService, createAnalysisService } from './services/analyses.js';
export type { AnalysisRunService, AnalysisService, AnalysisView } from './services/analyses.js';
export { createComponentOverridesService } from './services/component-overrides.js';
export type { ComponentOverridesService, OverridesView } from './services/component-overrides.js';
export { createSpecService } from './services/specs.js';
export type { SpecRevisionView, SpecService } from './services/specs.js';
export { bindingDigest, buildApprovalBinding, canonicalMoney } from './domain/approval-binding.js';
export type { ApprovalBinding } from './domain/approval-binding.js';
export {
  createApprovalService,
  expireApproval,
  expireOpenPlan,
  invalidateActiveApprovals,
  settlePlanAfterApproval,
} from './services/approvals.js';
export type { ApprovalService, ApprovalView } from './services/approvals.js';
export {
  APPROVAL_EXPIRED_REASON,
  beginApply,
  rejectApply,
  verifyApprovalAtExecution,
} from './services/apply-verification.js';
export type { ApplyVerification } from './services/apply-verification.js';
export { createSecretMaterializer } from './services/secret-materializer.js';
export type { SecretMaterializer } from './services/secret-materializer.js';
export {
  WEBHOOK_SECRET_PREFIX,
  createWebhookSubscriptionService,
  eventEnvelopeOf,
  pingEnvelopeOf,
} from './services/webhooks.js';
export type { WebhookSubscriptionService } from './services/webhooks.js';
export { assertWebhookUrlAllowed, classifyAddress } from './domain/ssrf.js';
export type { AddressClass, WebhookUrlOptions } from './domain/ssrf.js';
