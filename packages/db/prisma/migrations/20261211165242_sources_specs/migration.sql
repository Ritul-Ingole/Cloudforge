-- CreateEnum
CREATE TYPE "TargetKind" AS ENUM ('simulated', 'local_docker', 'aws');

-- CreateEnum
CREATE TYPE "RepoProvider" AS ENUM ('github', 'local_fixture');

-- CreateEnum
CREATE TYPE "RefType" AS ENUM ('branch', 'pull_request', 'commit');

-- CreateEnum
CREATE TYPE "AnalysisStatus" AS ENUM ('queued', 'running', 'succeeded', 'unsupported', 'failed');

-- CreateEnum
CREATE TYPE "SpecRevisionSource" AS ENUM ('manual', 'analysis', 'ai_proposal');

-- CreateEnum
CREATE TYPE "InboundDeliveryStatus" AS ENUM ('received', 'processed', 'ignored', 'failed');

-- CreateTable
CREATE TABLE "deployment_targets" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "name" VARCHAR(40) NOT NULL,
    "kind" "TargetKind" NOT NULL,
    "config" JSONB NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "live_enabled" BOOLEAN NOT NULL DEFAULT false,
    "config_version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "deployment_targets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "secrets" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "scope_key" VARCHAR(36) NOT NULL,
    "name" VARCHAR(63) NOT NULL,
    "ciphertext" BYTEA NOT NULL,
    "key_version" INTEGER NOT NULL,
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "secrets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "github_installations" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "installation_id" BIGINT NOT NULL,
    "account_login" VARCHAR(39) NOT NULL,
    "account_type" VARCHAR(20) NOT NULL,
    "repository_selection" VARCHAR(10) NOT NULL,
    "permissions" JSONB NOT NULL,
    "suspended_at" TIMESTAMPTZ(3),
    "deleted_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "github_installations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "repositories" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "provider" "RepoProvider" NOT NULL,
    "github_installation_id" UUID,
    "provider_repo_id" VARCHAR(100) NOT NULL,
    "full_name" VARCHAR(200) NOT NULL,
    "default_branch" VARCHAR(255) NOT NULL,
    "is_private" BOOLEAN NOT NULL DEFAULT true,
    "trusted_for_build" BOOLEAN NOT NULL DEFAULT false,
    "connected_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "disconnected_at" TIMESTAMPTZ(3),

    CONSTRAINT "repositories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "repository_snapshots" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "repository_id" UUID NOT NULL,
    "commit_sha" CHAR(40) NOT NULL,
    "ref_type" "RefType",
    "ref_name" VARCHAR(255),
    "file_count" INTEGER NOT NULL,
    "total_bytes" INTEGER NOT NULL,
    "tree_digest" CHAR(64) NOT NULL,
    "fetched_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "repository_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "projects" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "repository_id" UUID NOT NULL,
    "name" VARCHAR(60) NOT NULL,
    "slug" VARCHAR(40) NOT NULL,
    "root_path" VARCHAR(255) NOT NULL DEFAULT '.',
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "archived_at" TIMESTAMPTZ(3),

    CONSTRAINT "projects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "analyses" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "snapshot_id" UUID NOT NULL,
    "operation_id" UUID,
    "status" "AnalysisStatus" NOT NULL,
    "analyzer_version" VARCHAR(20) NOT NULL,
    "result" JSONB,
    "result_digest" CHAR(64),
    "error_code" VARCHAR(60),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(3),

    CONSTRAINT "analyses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "component_overrides" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "overrides" JSONB NOT NULL,
    "updated_by_user_id" UUID,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "component_overrides_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "environment_specs" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "name" VARCHAR(60) NOT NULL,
    "latest_revision" INTEGER NOT NULL DEFAULT 0,
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "archived_at" TIMESTAMPTZ(3),

    CONSTRAINT "environment_specs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spec_revisions" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "spec_id" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "source" "SpecRevisionSource" NOT NULL,
    "content_yaml" TEXT NOT NULL,
    "normalized" JSONB NOT NULL,
    "spec_digest" CHAR(64) NOT NULL,
    "schema_version" VARCHAR(40) NOT NULL,
    "ai_proposal_id" UUID,
    "created_by_user_id" UUID,
    "created_by_api_key_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "spec_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inbound_webhook_deliveries" (
    "id" UUID NOT NULL,
    "provider" VARCHAR(20) NOT NULL,
    "delivery_id" VARCHAR(100) NOT NULL,
    "event" VARCHAR(60) NOT NULL,
    "action" VARCHAR(60),
    "organization_id" UUID,
    "status" "InboundDeliveryStatus" NOT NULL,
    "payload_digest" CHAR(64) NOT NULL,
    "error_code" VARCHAR(60),
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ(3),

    CONSTRAINT "inbound_webhook_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "deployment_targets_organization_id_id_key" ON "deployment_targets"("organization_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "deployment_targets_organization_id_name_key" ON "deployment_targets"("organization_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "secrets_organization_id_id_key" ON "secrets"("organization_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "secrets_organization_id_scope_key_name_key" ON "secrets"("organization_id", "scope_key", "name");

-- CreateIndex
CREATE UNIQUE INDEX "github_installations_installation_id_key" ON "github_installations"("installation_id");

-- CreateIndex
CREATE UNIQUE INDEX "github_installations_organization_id_id_key" ON "github_installations"("organization_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "repositories_organization_id_id_key" ON "repositories"("organization_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "repositories_organization_id_provider_provider_repo_id_key" ON "repositories"("organization_id", "provider", "provider_repo_id");

-- CreateIndex
CREATE UNIQUE INDEX "repository_snapshots_organization_id_id_key" ON "repository_snapshots"("organization_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "repository_snapshots_repository_id_commit_sha_key" ON "repository_snapshots"("repository_id", "commit_sha");

-- CreateIndex
CREATE UNIQUE INDEX "projects_organization_id_id_key" ON "projects"("organization_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "projects_organization_id_slug_key" ON "projects"("organization_id", "slug");

-- CreateIndex
CREATE INDEX "analyses_project_id_created_at_idx" ON "analyses"("project_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "analyses_organization_id_id_key" ON "analyses"("organization_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "component_overrides_organization_id_id_key" ON "component_overrides"("organization_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "component_overrides_organization_id_project_id_key" ON "component_overrides"("organization_id", "project_id");

-- CreateIndex
CREATE UNIQUE INDEX "environment_specs_organization_id_id_key" ON "environment_specs"("organization_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "environment_specs_project_id_name_key" ON "environment_specs"("project_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "spec_revisions_organization_id_id_key" ON "spec_revisions"("organization_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "spec_revisions_spec_id_revision_key" ON "spec_revisions"("spec_id", "revision");

-- CreateIndex
CREATE INDEX "inbound_webhook_deliveries_received_at_idx" ON "inbound_webhook_deliveries"("received_at");

-- CreateIndex
CREATE UNIQUE INDEX "inbound_webhook_deliveries_provider_delivery_id_key" ON "inbound_webhook_deliveries"("provider", "delivery_id");

-- AddForeignKey
ALTER TABLE "deployment_targets" ADD CONSTRAINT "deployment_targets_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "secrets" ADD CONSTRAINT "secrets_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_installations" ADD CONSTRAINT "github_installations_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repositories" ADD CONSTRAINT "repositories_github_installation_id_fkey" FOREIGN KEY ("github_installation_id") REFERENCES "github_installations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repositories" ADD CONSTRAINT "repositories_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repository_snapshots" ADD CONSTRAINT "repository_snapshots_organization_id_repository_id_fkey" FOREIGN KEY ("organization_id", "repository_id") REFERENCES "repositories"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "projects" ADD CONSTRAINT "projects_organization_id_repository_id_fkey" FOREIGN KEY ("organization_id", "repository_id") REFERENCES "repositories"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "analyses" ADD CONSTRAINT "analyses_organization_id_project_id_fkey" FOREIGN KEY ("organization_id", "project_id") REFERENCES "projects"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "analyses" ADD CONSTRAINT "analyses_organization_id_snapshot_id_fkey" FOREIGN KEY ("organization_id", "snapshot_id") REFERENCES "repository_snapshots"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "component_overrides" ADD CONSTRAINT "component_overrides_organization_id_project_id_fkey" FOREIGN KEY ("organization_id", "project_id") REFERENCES "projects"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "environment_specs" ADD CONSTRAINT "environment_specs_organization_id_project_id_fkey" FOREIGN KEY ("organization_id", "project_id") REFERENCES "projects"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spec_revisions" ADD CONSTRAINT "spec_revisions_organization_id_spec_id_fkey" FOREIGN KEY ("organization_id", "spec_id") REFERENCES "environment_specs"("organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- CF-011
ALTER TABLE secrets ADD CONSTRAINT secrets_name_check CHECK (name ~ '^[a-z][a-z0-9-]{1,62}$');
ALTER TABLE projects ADD CONSTRAINT projects_slug_check CHECK (slug ~ '^[a-z][a-z0-9-]{1,38}[a-z0-9]$');
ALTER TABLE projects ADD CONSTRAINT projects_root_path_check CHECK (root_path !~ '(^/|\.\.)');
CREATE TRIGGER spec_revisions_no_update BEFORE UPDATE ON spec_revisions
  FOR EACH ROW EXECUTE FUNCTION cf_prevent_update();
