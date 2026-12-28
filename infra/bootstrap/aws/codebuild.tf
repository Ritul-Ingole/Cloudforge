# Image builder (AWS_ARCHITECTURE section 3): small privileged Linux build, S3 source, logs kept 3 days.

resource "aws_cloudwatch_log_group" "builder" {
  name              = "/aws/codebuild/${local.codebuild_name}"
  retention_in_days = 3
}

resource "aws_codebuild_project" "builder" {
  name           = local.codebuild_name
  service_role   = aws_iam_role.codebuild.arn
  build_timeout  = 15
  queued_timeout = 60

  source {
    type     = "S3"
    location = "${aws_s3_bucket.artifacts.bucket}/build-sources/"
  }

  artifacts {
    type = "NO_ARTIFACTS"
  }

  environment {
    compute_type    = "BUILD_GENERAL1_SMALL"
    image           = "aws/codebuild/standard:7.0"
    type            = "LINUX_CONTAINER"
    privileged_mode = true
  }

  logs_config {
    cloudwatch_logs {
      group_name = aws_cloudwatch_log_group.builder.name
      status     = "ENABLED"
    }
  }
}
