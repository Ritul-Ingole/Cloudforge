variable "name_prefix" {
  description = "Resource name prefix of the environment (cf-<name>-<short>). Also the task family and service name."
  type        = string

  validation {
    condition     = can(regex("^cf-[a-z0-9-]{3,40}$", var.name_prefix))
    error_message = "name_prefix must match ^cf-[a-z0-9-]{3,40}$."
  }
}

variable "cluster_arn" {
  description = "ECS cluster of the bootstrap root."
  type        = string

  validation {
    condition     = can(regex("^arn:aws:ecs:ap-south-1:[0-9]{12}:cluster/[A-Za-z0-9_-]+$", var.cluster_arn))
    error_message = "cluster_arn must be an ECS cluster ARN in ap-south-1."
  }
}

variable "subnet_ids" {
  description = "Public subnets (no NAT in MVP)."
  type        = list(string)

  validation {
    condition     = length(var.subnet_ids) >= 1 && alltrue([for id in var.subnet_ids : can(regex("^subnet-[0-9a-f]{8,17}$", id))])
    error_message = "subnet_ids must hold at least one subnet ID."
  }
}

variable "security_group_id" {
  description = "Security group from aws-env-base."
  type        = string

  validation {
    condition     = can(regex("^sg-[0-9a-f]{8,17}$", var.security_group_id))
    error_message = "security_group_id must be a security group ID."
  }
}

variable "execution_role_arn" {
  description = "ECS task execution role. The tasks get no task role."
  type        = string

  validation {
    condition     = can(regex("^arn:aws:iam::[0-9]{12}:role/[A-Za-z0-9+=,.@_/-]+$", var.execution_role_arn))
    error_message = "execution_role_arn must be an IAM role ARN."
  }
}

variable "task_cpu" {
  description = "Task CPU units (Fargate sizes)."
  type        = number

  validation {
    condition     = contains([256, 512, 1024, 2048, 4096], var.task_cpu)
    error_message = "task_cpu must be one of 256, 512, 1024, 2048, 4096."
  }
}

variable "task_memory" {
  description = "Task memory in MiB."
  type        = number

  validation {
    condition     = var.task_memory >= 512 && var.task_memory <= 30720
    error_message = "task_memory must be from 512 to 30720 MiB."
  }
}

variable "capacity_provider" {
  description = "Fargate capacity provider."
  type        = string

  validation {
    condition     = contains(["FARGATE", "FARGATE_SPOT"], var.capacity_provider)
    error_message = "capacity_provider must be FARGATE or FARGATE_SPOT."
  }
}

variable "region" {
  description = "Region of the sandbox."
  type        = string

  validation {
    condition     = var.region == "ap-south-1"
    error_message = "region must be ap-south-1."
  }
}

variable "log_group_name" {
  description = "Log group from aws-env-base."
  type        = string

  validation {
    condition     = can(regex("^/cloudforge/cf-[a-z0-9-]{3,40}$", var.log_group_name))
    error_message = "log_group_name must be a /cloudforge/cf-* log group."
  }
}

variable "tags" {
  description = "Ownership tags. cloudforge.managed is always set to true by the module."
  type        = map(string)

  validation {
    condition     = alltrue([for key in keys(var.tags) : can(regex("^[a-z][a-z0-9._-]{0,62}$", key))])
    error_message = "Tag keys must match ^[a-z][a-z0-9._-]{0,62}$."
  }

  validation {
    condition     = alltrue([for key, value in var.tags : key != "cloudforge.managed" || value == "true"])
    error_message = "cloudforge.managed must be \"true\" when it is set."
  }
}

variable "containers" {
  description = "Containers of the single Fargate task. Secrets are SSM parameter ARNs, never values."
  type = list(object({
    name        = string
    image       = string
    cpu         = number
    memory      = number
    port        = number
    environment = map(string)
    secrets     = map(string)
    health = object({
      kind         = string
      path         = string
      interval     = number
      timeout      = number
      start_period = number
    })
    depends_on = list(string)
  }))

  validation {
    condition     = length(var.containers) >= 1 && length(var.containers) <= 8
    error_message = "A task holds from 1 to 8 containers."
  }

  validation {
    condition     = alltrue([for c in var.containers : can(regex("^[a-z][a-z0-9-]{0,18}[a-z0-9]$|^[a-z]$", c.name))])
    error_message = "Container names must be lowercase DNS-style names."
  }

  validation {
    condition     = alltrue([for c in var.containers : can(regex("@sha256:[0-9a-f]{64}$", c.image))])
    error_message = "Every image must be pinned by digest (@sha256:<64 hex>)."
  }

  validation {
    condition     = alltrue([for c in var.containers : c.port >= 1024 && c.port <= 65535])
    error_message = "Container ports must be from 1024 to 65535."
  }

  validation {
    condition     = alltrue([for c in var.containers : contains(["http", "postgres"], c.health.kind)])
    error_message = "health.kind must be http or postgres."
  }

  validation {
    condition     = alltrue([for c in var.containers : alltrue([for arn in values(c.secrets) : can(regex("^arn:aws:ssm:ap-south-1:[0-9]{12}:parameter/cloudforge/", arn))])])
    error_message = "Secrets must be SSM parameter ARNs under /cloudforge/."
  }
}
