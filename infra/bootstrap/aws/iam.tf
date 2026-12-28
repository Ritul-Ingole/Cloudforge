# IAM roles of AWS_ARCHITECTURE section 5. Each policy is a template under policies/ and is unit-tested for least
# privilege (test/aws-policies.test.ts). The provisioner session lasts at most one hour.

resource "aws_iam_role" "provisioner" {
  name                 = "cloudforge-provisioner"
  max_session_duration = 3600

  assume_role_policy = templatefile("${path.module}/policies/provisioner.trust.json.tftpl", {
    principals_json = jsonencode(var.worker_principal_arns)
  })
}

resource "aws_iam_role_policy" "provisioner" {
  name = "cloudforge-provisioner"
  role = aws_iam_role.provisioner.id

  policy = templatefile("${path.module}/policies/provisioner.json.tftpl", {
    account_id            = var.account_id
    region                = var.region
    cluster_arn           = aws_ecs_cluster.sandbox.arn
    execution_role_arn    = aws_iam_role.ecs_execution.arn
    state_bucket_arn      = aws_s3_bucket.state.arn
    artifacts_bucket_arn  = aws_s3_bucket.artifacts.arn
    vpc_arn               = aws_vpc.main.arn
    codebuild_project_arn = aws_codebuild_project.builder.arn
    ecr_repository_arn    = aws_ecr_repository.env.arn
  })
}

resource "aws_iam_role" "ecs_execution" {
  name = "cloudforge-ecs-execution"

  assume_role_policy = templatefile("${path.module}/policies/ecs-execution.trust.json.tftpl", {
    account_id = var.account_id
  })
}

resource "aws_iam_role_policy" "ecs_execution" {
  name = "cloudforge-ecs-execution"
  role = aws_iam_role.ecs_execution.id

  policy = templatefile("${path.module}/policies/ecs-execution.json.tftpl", {
    account_id         = var.account_id
    region             = var.region
    ecr_repository_arn = aws_ecr_repository.env.arn
  })
}

resource "aws_iam_role" "codebuild" {
  name = "cloudforge-codebuild"

  assume_role_policy = templatefile("${path.module}/policies/codebuild.trust.json.tftpl", {
    account_id = var.account_id
  })
}

resource "aws_iam_role_policy" "codebuild" {
  name = "cloudforge-codebuild"
  role = aws_iam_role.codebuild.id

  policy = templatefile("${path.module}/policies/codebuild.json.tftpl", {
    account_id           = var.account_id
    region               = var.region
    artifacts_bucket_arn = aws_s3_bucket.artifacts.arn
    ecr_repository_arn   = aws_ecr_repository.env.arn
  })
}
