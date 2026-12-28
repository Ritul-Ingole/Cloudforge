# Values for the `aws` target configuration (TERRAFORM_EXECUTION section 3, AwsTargetConfigSchema).

output "account_id" {
  value = var.account_id
}

output "region" {
  value = var.region
}

output "provisioner_role_arn" {
  value = aws_iam_role.provisioner.arn
}

output "execution_role_arn" {
  value = aws_iam_role.ecs_execution.arn
}

output "cluster_arn" {
  value = aws_ecs_cluster.sandbox.arn
}

output "vpc_id" {
  value = aws_vpc.main.id
}

output "subnet_ids" {
  value = [aws_subnet.a.id, aws_subnet.b.id]
}

output "state_bucket" {
  value = aws_s3_bucket.state.bucket
}

output "artifacts_bucket" {
  value = aws_s3_bucket.artifacts.bucket
}

output "ecr_repository_uri" {
  value = aws_ecr_repository.env.repository_url
}

output "codebuild_project_name" {
  value = aws_codebuild_project.builder.name
}

output "ssm_prefix" {
  value = "/cloudforge"
}
