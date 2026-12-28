# Bootstrap root for the AWS sandbox path (AWS_ARCHITECTURE section 3). Resources are split by file:
# s3.tf, ecr.tf, codebuild.tf, network.tf, ecs.tf, iam.tf, budget.tf. Outputs: outputs.tf.
#
# This root is validated only (CF-082). Nothing here is applied; applying is CF-086 with an approval record.

locals {
  state_bucket_name     = "cloudforge-state-${var.account_id}-${var.name_suffix}"
  artifacts_bucket_name = "cloudforge-artifacts-${var.account_id}-${var.name_suffix}"
  cluster_name          = "cloudforge-sandbox"
  codebuild_name        = "cloudforge-builder"
  ecr_repository_name   = "cloudforge-env"
}
