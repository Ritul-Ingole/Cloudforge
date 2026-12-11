-- CreateEnum
CREATE TYPE "EnvironmentStatus" AS ENUM ('pending', 'provisioning', 'ready', 'updating', 'degraded', 'failed', 'deleting', 'deleted', 'needs_intervention');

-- CreateEnum
CREATE TYPE "DeleteReason" AS ENUM ('manual', 'ttl', 'pr_closed', 'api', 'admin_force');

-- CreateEnum
CREATE TYPE "PlanStatus" AS ENUM ('rejected', 'compiled', 'preparing', 'awaiting_approval', 'approved', 'applying', 'applied', 'failed', 'superseded', 'expired', 'cancelled');

-- CreateEnum
CREATE TYPE "PlanAction" AS ENUM ('create', 'update');

-- CreateEnum
CREATE TYPE "ExecutionPlanStatus" AS ENUM ('accepted', 'rejected');

-- CreateEnum
CREATE TYPE "ApprovalStatus" AS ENUM ('active', 'consumed', 'expired', 'revoked', 'invalidated');

-- CreateEnum
CREATE TYPE "OperationType" AS ENUM ('analyze', 'prepare', 'apply', 'destroy', 'reconcile');

-- CreateEnum
CREATE TYPE "OperationStatus" AS ENUM ('queued', 'running', 'retry_wait', 'cancel_requested', 'succeeded', 'failed', 'cancelled', 'outcome_unknown');

-- CreateEnum
CREATE TYPE "FailureClass" AS ENUM ('retryable', 'non_retryable', 'uncertain');

-- CreateEnum
CREATE TYPE "AttemptOutcome" AS ENUM ('running', 'succeeded', 'failed_retryable', 'failed_permanent', 'cancelled', 'lease_lost', 'interrupted', 'outcome_unknown');

-- CreateEnum
CREATE TYPE "LogLevel" AS ENUM ('debug', 'info', 'warn', 'error');

-- CreateEnum
CREATE TYPE "ResourceStatus" AS ENUM ('planned', 'present', 'absent', 'unknown', 'orphaned');

-- CreateEnum
CREATE TYPE "ArtifactKind" AS ENUM ('container_image', 'tf_plan', 'source_archive');

-- CreateEnum
CREATE TYPE "IdempotencyStatus" AS ENUM ('in_progress', 'completed');

-- CreateEnum
CREATE TYPE "WebhookSubscriptionStatus" AS ENUM ('active', 'disabled');

-- CreateEnum
CREATE TYPE "WebhookDeliveryStatus" AS ENUM ('pending', 'retrying', 'succeeded', 'abandoned');

-- CreateEnum
CREATE TYPE "AiFeature" AS ENUM ('architect', 'diagnostics');

-- CreateEnum
CREATE TYPE "AiRequestStatus" AS ENUM ('succeeded', 'invalid_output', 'provider_error', 'timeout', 'rejected_budget');

-- CreateEnum
CREATE TYPE "AiProposalStatus" AS ENUM ('valid', 'partial', 'invalid');

-- CreateTable
CREATE TABLE "environments" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "target_id" UUID NOT NULL,
    "spec_id" UUID NOT NULL,
    "name" VARCHAR(32) NOT NULL,
    "name_key" VARCHAR(80) NOT NULL,
    "status" "EnvironmentStatus" NOT NULL DEFAULT 'pending',
    "ref_type" "RefType" NOT NULL,
    "ref_name" VARCHAR(255) NOT NULL,
    "pull_request_number" INTEGER,
    "latest_commit_sha" CHAR(40),
    "current_commit_sha" CHAR(40),
    "ttl_hours" INTEGER NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "extension_count" INTEGER NOT NULL DEFAULT 0,
    "active_operation_id" UUID,
    "open_plan_id" UUID,
    "last_applied_plan_id" UUID,
    "delete_requested_at" TIMESTAMPTZ(3),
    "delete_reason" "DeleteReason",
    "delete_requested_by" VARCHAR(80),
    "endpoints" JSONB NOT NULL DEFAULT '[]',
    "needs_intervention_reason" VARCHAR(200),
    "consecutive_health_failures" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by_user_id" UUID,
    "created_by_api_key_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "environments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "plans" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "environment_id" UUID NOT NULL,
    "spec_revision_id" UUID NOT NULL,
    "action" "PlanAction" NOT NULL,
    "status" "PlanStatus" NOT NULL,
    "status_reason" VARCHAR(60),
    "commit_sha" CHAR(40) NOT NULL,
    "planning_profile" VARCHAR(30) NOT NULL,
    "compiler_version" VARCHAR(20) NOT NULL,
    "catalog_version" VARCHAR(40) NOT NULL,
    "policy_version" VARCHAR(40) NOT NULL,
    "pricing_version" VARCHAR(60) NOT NULL,
    "plan_digest" CHAR(64),
    "document" JSONB NOT NULL,
    "cost_hourly_usd" DECIMAL(12,6),
    "cost_total_usd" DECIMAL(12,4),
    "cost_status" VARCHAR(12) NOT NULL,
    "execution_plan_id" UUID,
    "superseded_by_plan_id" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by_user_id" UUID,
    "created_by_api_key_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "execution_plans" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "plan_id" UUID NOT NULL,
    "operation_id" UUID NOT NULL,
    "status" "ExecutionPlanStatus" NOT NULL,
    "target_kind" "TargetKind" NOT NULL,
    "execution_plan_digest" CHAR(64) NOT NULL,
    "artifact_id" UUID,
    "change_summary" JSONB NOT NULL,
    "conformance" JSONB NOT NULL,
    "policy_result" JSONB NOT NULL,
    "image_digests" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "execution_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "approvals" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "plan_id" UUID NOT NULL,
    "execution_plan_id" UUID NOT NULL,
    "status" "ApprovalStatus" NOT NULL,
    "approver_user_id" UUID,
    "approver_api_key_id" UUID,
    "binding" JSONB NOT NULL,
    "binding_digest" CHAR(64) NOT NULL,
    "cost_ceiling_usd_per_hour" DECIMAL(12,6) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "consumed_at" TIMESTAMPTZ(3),
    "consumed_by_operation_id" UUID,
    "revoked_at" TIMESTAMPTZ(3),
    "invalidated_reason" VARCHAR(60),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "approvals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "operations" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "type" "OperationType" NOT NULL,
    "status" "OperationStatus" NOT NULL,
    "phase" VARCHAR(30),
    "environment_id" UUID,
    "project_id" UUID,
    "plan_id" UUID,
    "analysis_id" UUID,
    "requested_by" VARCHAR(80) NOT NULL,
    "reason" VARCHAR(40),
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL,
    "next_attempt_at" TIMESTAMPTZ(3),
    "lease_owner" VARCHAR(100),
    "lease_expires_at" TIMESTAMPTZ(3),
    "fencing_token" BIGINT NOT NULL DEFAULT 0,
    "cancel_requested_at" TIMESTAMPTZ(3),
    "failure_code" VARCHAR(60),
    "failure_class" "FailureClass",
    "failure_message" VARCHAR(500),
    "result" JSONB,
    "correlation_id" UUID NOT NULL,
    "started_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "operations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "operation_attempts" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "operation_id" UUID NOT NULL,
    "attempt_number" INTEGER NOT NULL,
    "worker_id" VARCHAR(100) NOT NULL,
    "fencing_token" BIGINT NOT NULL,
    "started_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ(3),
    "outcome" "AttemptOutcome" NOT NULL DEFAULT 'running',
    "failure_code" VARCHAR(60),
    "phase_reached" VARCHAR(30),

    CONSTRAINT "operation_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "operation_log_lines" (
    "id" BIGSERIAL NOT NULL,
    "organization_id" UUID NOT NULL,
    "operation_id" UUID NOT NULL,
    "attempt_number" INTEGER NOT NULL,
    "seq" INTEGER NOT NULL,
    "ts" TIMESTAMPTZ(3) NOT NULL,
    "level" "LogLevel" NOT NULL,
    "phase" VARCHAR(30),
    "message" VARCHAR(2000) NOT NULL,

    CONSTRAINT "operation_log_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "resources" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "environment_id" UUID NOT NULL,
    "address" VARCHAR(300) NOT NULL,
    "resource_type" VARCHAR(80) NOT NULL,
    "component" VARCHAR(32),
    "provider_id" VARCHAR(300),
    "status" "ResourceStatus" NOT NULL,
    "attributes" JSONB NOT NULL DEFAULT '{}',
    "last_observed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "resources_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "artifacts" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "kind" "ArtifactKind" NOT NULL,
    "environment_id" UUID,
    "plan_id" UUID,
    "build_key" CHAR(64),
    "uri" VARCHAR(500) NOT NULL,
    "digest" VARCHAR(80) NOT NULL,
    "size_bytes" BIGINT,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3),
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "artifacts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "domain_events" (
    "seq" BIGSERIAL NOT NULL,
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "type" VARCHAR(60) NOT NULL,
    "schema_version" INTEGER NOT NULL DEFAULT 1,
    "subject_kind" VARCHAR(30) NOT NULL,
    "subject_id" UUID NOT NULL,
    "environment_id" UUID,
    "correlation_id" UUID,
    "causation_id" UUID,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "data" JSONB NOT NULL,

    CONSTRAINT "domain_events_pkey" PRIMARY KEY ("seq")
);

-- CreateTable
CREATE TABLE "outbox_messages" (
    "seq" BIGSERIAL NOT NULL,
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "topic" VARCHAR(40) NOT NULL,
    "message_type" VARCHAR(60) NOT NULL,
    "payload" JSONB NOT NULL,
    "available_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMPTZ(3),
    "publish_attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" VARCHAR(500),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "outbox_messages_pkey" PRIMARY KEY ("seq")
);

-- CreateTable
CREATE TABLE "idempotency_records" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "principal_key" VARCHAR(80) NOT NULL,
    "key" VARCHAR(100) NOT NULL,
    "method" VARCHAR(10) NOT NULL,
    "path" VARCHAR(300) NOT NULL,
    "fingerprint" CHAR(64) NOT NULL,
    "status" "IdempotencyStatus" NOT NULL,
    "response_status" INTEGER,
    "response_body" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "idempotency_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_subscriptions" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "url" VARCHAR(500) NOT NULL,
    "description" VARCHAR(200),
    "secret_ciphertext" BYTEA NOT NULL,
    "secret_key_version" INTEGER NOT NULL,
    "event_types" TEXT[],
    "status" "WebhookSubscriptionStatus" NOT NULL DEFAULT 'active',
    "consecutive_failures" INTEGER NOT NULL DEFAULT 0,
    "created_by_user_id" UUID,
    "created_by_api_key_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "disabled_at" TIMESTAMPTZ(3),

    CONSTRAINT "webhook_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_deliveries" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "subscription_id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    "event_seq" BIGINT NOT NULL,
    "status" "WebhookDeliveryStatus" NOT NULL,
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3),
    "last_status_code" INTEGER,
    "last_error" VARCHAR(300),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "delivered_at" TIMESTAMPTZ(3),

    CONSTRAINT "webhook_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "event_cursors" (
    "name" VARCHAR(40) NOT NULL,
    "last_seq" BIGINT NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "event_cursors_pkey" PRIMARY KEY ("name")
);

-- CreateTable
CREATE TABLE "ai_requests" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "feature" "AiFeature" NOT NULL,
    "user_id" UUID,
    "api_key_id" UUID,
    "provider" VARCHAR(20) NOT NULL,
    "model_id" VARCHAR(120),
    "prompt_template_version" VARCHAR(40) NOT NULL,
    "input_tokens" INTEGER,
    "output_tokens" INTEGER,
    "latency_ms" INTEGER,
    "status" "AiRequestStatus" NOT NULL,
    "estimated_cost_usd" DECIMAL(12,6),
    "transcript" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_proposals" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "ai_request_id" UUID NOT NULL,
    "status" "AiProposalStatus" NOT NULL,
    "prompt_sha256" CHAR(64) NOT NULL,
    "proposal" JSONB NOT NULL,
    "spec_yaml" TEXT,
    "validation" JSONB NOT NULL,
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ai_proposals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_diagnoses" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "operation_id" UUID NOT NULL,
    "ai_request_id" UUID NOT NULL,
    "report" JSONB NOT NULL,
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ai_diagnoses_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "environments_organization_id_status_idx" ON "environments"("organization_id", "status");

-- CreateIndex
CREATE INDEX "environments_status_expires_at_idx" ON "environments"("status", "expires_at");

-- CreateIndex
CREATE INDEX "environments_project_id_idx" ON "environments"("project_id");

-- CreateIndex
CREATE INDEX "environments_pull_request_number_idx" ON "environments"("pull_request_number");

-- CreateIndex
CREATE UNIQUE INDEX "environments_organization_id_id_key" ON "environments"("organization_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "environments_organization_id_name_key_key" ON "environments"("organization_id", "name_key");

-- CreateIndex
CREATE INDEX "plans_environment_id_created_at_idx" ON "plans"("environment_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "plans_status_idx" ON "plans"("status");

-- CreateIndex
CREATE UNIQUE INDEX "plans_organization_id_id_key" ON "plans"("organization_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "execution_plans_operation_id_key" ON "execution_plans"("operation_id");

-- CreateIndex
CREATE INDEX "execution_plans_plan_id_idx" ON "execution_plans"("plan_id");

-- CreateIndex
CREATE UNIQUE INDEX "execution_plans_organization_id_id_key" ON "execution_plans"("organization_id", "id");

-- CreateIndex
CREATE INDEX "approvals_plan_id_idx" ON "approvals"("plan_id");

-- CreateIndex
CREATE INDEX "approvals_status_expires_at_idx" ON "approvals"("status", "expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "approvals_organization_id_id_key" ON "approvals"("organization_id", "id");

-- CreateIndex
CREATE INDEX "operations_status_next_attempt_at_idx" ON "operations"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "operations_status_lease_expires_at_idx" ON "operations"("status", "lease_expires_at");

-- CreateIndex
CREATE INDEX "operations_environment_id_created_at_idx" ON "operations"("environment_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "operations_organization_id_created_at_idx" ON "operations"("organization_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "operations_organization_id_id_key" ON "operations"("organization_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "operation_attempts_organization_id_id_key" ON "operation_attempts"("organization_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "operation_attempts_operation_id_attempt_number_key" ON "operation_attempts"("operation_id", "attempt_number");

-- CreateIndex
CREATE INDEX "operation_log_lines_ts_idx" ON "operation_log_lines"("ts");

-- CreateIndex
CREATE UNIQUE INDEX "operation_log_lines_operation_id_seq_key" ON "operation_log_lines"("operation_id", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "resources_organization_id_id_key" ON "resources"("organization_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "resources_environment_id_address_key" ON "resources"("environment_id", "address");

-- CreateIndex
CREATE UNIQUE INDEX "artifacts_build_key_key" ON "artifacts"("build_key");

-- CreateIndex
CREATE INDEX "artifacts_kind_expires_at_idx" ON "artifacts"("kind", "expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "artifacts_organization_id_id_key" ON "artifacts"("organization_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "domain_events_id_key" ON "domain_events"("id");

-- CreateIndex
CREATE INDEX "domain_events_organization_id_seq_idx" ON "domain_events"("organization_id", "seq");

-- CreateIndex
CREATE INDEX "domain_events_environment_id_seq_idx" ON "domain_events"("environment_id", "seq");

-- CreateIndex
CREATE INDEX "domain_events_occurred_at_idx" ON "domain_events"("occurred_at");

-- CreateIndex
CREATE UNIQUE INDEX "outbox_messages_id_key" ON "outbox_messages"("id");

-- CreateIndex
CREATE INDEX "outbox_messages_published_at_seq_idx" ON "outbox_messages"("published_at", "seq");

-- CreateIndex
CREATE INDEX "idempotency_records_expires_at_idx" ON "idempotency_records"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "idempotency_records_organization_id_principal_key_key_key" ON "idempotency_records"("organization_id", "principal_key", "key");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_subscriptions_organization_id_id_key" ON "webhook_subscriptions"("organization_id", "id");

-- CreateIndex
CREATE INDEX "webhook_deliveries_status_next_attempt_at_idx" ON "webhook_deliveries"("status", "next_attempt_at");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_deliveries_organization_id_id_key" ON "webhook_deliveries"("organization_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_deliveries_subscription_id_event_id_key" ON "webhook_deliveries"("subscription_id", "event_id");

-- CreateIndex
CREATE INDEX "ai_requests_organization_id_feature_created_at_idx" ON "ai_requests"("organization_id", "feature", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "ai_requests_organization_id_id_key" ON "ai_requests"("organization_id", "id");

-- CreateIndex
CREATE INDEX "ai_proposals_project_id_created_at_idx" ON "ai_proposals"("project_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "ai_proposals_organization_id_id_key" ON "ai_proposals"("organization_id", "id");

-- CreateIndex
CREATE INDEX "ai_diagnoses_operation_id_idx" ON "ai_diagnoses"("operation_id");

-- CreateIndex
CREATE UNIQUE INDEX "ai_diagnoses_organization_id_id_key" ON "ai_diagnoses"("organization_id", "id");

-- AddForeignKey
ALTER TABLE "environments" ADD CONSTRAINT "environments_organization_id_project_id_fkey" FOREIGN KEY ("organization_id", "project_id") REFERENCES "projects"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "environments" ADD CONSTRAINT "environments_organization_id_target_id_fkey" FOREIGN KEY ("organization_id", "target_id") REFERENCES "deployment_targets"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "environments" ADD CONSTRAINT "environments_organization_id_spec_id_fkey" FOREIGN KEY ("organization_id", "spec_id") REFERENCES "environment_specs"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "plans" ADD CONSTRAINT "plans_organization_id_environment_id_fkey" FOREIGN KEY ("organization_id", "environment_id") REFERENCES "environments"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "plans" ADD CONSTRAINT "plans_organization_id_spec_revision_id_fkey" FOREIGN KEY ("organization_id", "spec_revision_id") REFERENCES "spec_revisions"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_plans" ADD CONSTRAINT "execution_plans_organization_id_plan_id_fkey" FOREIGN KEY ("organization_id", "plan_id") REFERENCES "plans"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_organization_id_plan_id_fkey" FOREIGN KEY ("organization_id", "plan_id") REFERENCES "plans"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_organization_id_execution_plan_id_fkey" FOREIGN KEY ("organization_id", "execution_plan_id") REFERENCES "execution_plans"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "operations" ADD CONSTRAINT "operations_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "operation_attempts" ADD CONSTRAINT "operation_attempts_organization_id_operation_id_fkey" FOREIGN KEY ("organization_id", "operation_id") REFERENCES "operations"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "operation_log_lines" ADD CONSTRAINT "operation_log_lines_organization_id_operation_id_fkey" FOREIGN KEY ("organization_id", "operation_id") REFERENCES "operations"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "resources" ADD CONSTRAINT "resources_organization_id_environment_id_fkey" FOREIGN KEY ("organization_id", "environment_id") REFERENCES "environments"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_subscriptions" ADD CONSTRAINT "webhook_subscriptions_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_organization_id_subscription_id_fkey" FOREIGN KEY ("organization_id", "subscription_id") REFERENCES "webhook_subscriptions"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_requests" ADD CONSTRAINT "ai_requests_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_proposals" ADD CONSTRAINT "ai_proposals_organization_id_project_id_fkey" FOREIGN KEY ("organization_id", "project_id") REFERENCES "projects"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- CF-012
ALTER TABLE environments ADD CONSTRAINT environments_ttl_check CHECK (ttl_hours BETWEEN 1 AND 168);
ALTER TABLE environments ADD CONSTRAINT environments_name_check CHECK (name ~ '^[a-z][a-z0-9-]{0,30}[a-z0-9]$');
ALTER TABLE plans ADD CONSTRAINT plans_profile_check CHECK (planning_profile IN ('minimal-cost','balanced'));
ALTER TABLE plans ADD CONSTRAINT plans_cost_status_check
  CHECK (cost_status IN ('exact','estimated','provisional','partial','unknown'));
ALTER TABLE operations ADD CONSTRAINT operations_attempts_check
  CHECK (max_attempts BETWEEN 1 AND 10 AND attempt_count >= 0);
CREATE TRIGGER domain_events_no_update BEFORE UPDATE ON domain_events
  FOR EACH ROW EXECUTE FUNCTION cf_prevent_update();

CREATE OR REPLACE FUNCTION cf_notify_domain_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('cf_events', json_build_object(
    'seq', NEW.seq, 'organizationId', NEW.organization_id, 'environmentId', NEW.environment_id)::text);
  RETURN NEW;
END $$;
CREATE TRIGGER domain_events_notify AFTER INSERT ON domain_events
  FOR EACH ROW EXECUTE FUNCTION cf_notify_domain_event();
