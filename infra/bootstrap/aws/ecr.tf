# Environment image repository (AWS_ARCHITECTURE section 3): immutable tags, scan on push, lifecycle rules.

resource "aws_ecr_repository" "env" {
  name                 = local.ecr_repository_name
  image_tag_mutability = "IMMUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_lifecycle_policy" "env" {
  repository = aws_ecr_repository.env.name

  policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "Expire untagged images after 1 day"
        selection = {
          tagStatus   = "untagged"
          countType   = "sinceImagePushed"
          countUnit   = "days"
          countNumber = 1
        }
        action = {
          type = "expire"
        }
      },
      {
        rulePriority = 2
        description  = "Keep the last 20 images"
        selection = {
          tagStatus   = "any"
          countType   = "imageCountMore"
          countNumber = 20
        }
        action = {
          type = "expire"
        }
      },
    ]
  })
}
