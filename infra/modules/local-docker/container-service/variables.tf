variable "name" {
  description = "Container name."
  type        = string

  validation {
    condition     = can(regex("^cf-[a-z0-9-]{3,55}$", var.name))
    error_message = "name must match ^cf-[a-z0-9-]{3,55}$."
  }
}

variable "image_id" {
  description = "Local image ID (sha256 digest) built from the repository."
  type        = string

  validation {
    condition     = can(regex("^sha256:[0-9a-f]{64}$", var.image_id))
    error_message = "image_id must match ^sha256:[0-9a-f]{64}$."
  }
}

variable "network_name" {
  description = "Docker network the container joins."
  type        = string
}

variable "alias" {
  description = "Network alias, the component name."
  type        = string

  validation {
    condition     = can(regex("^(?:[a-z][a-z0-9-]{0,18}[a-z0-9]|[a-z])$", var.alias))
    error_message = "alias must be a component name."
  }
}

variable "port" {
  description = "Port the container listens on inside the network."
  type        = number

  validation {
    condition     = floor(var.port) == var.port && var.port >= 1024 && var.port <= 65535
    error_message = "port must be an integer from 1024 to 65535."
  }
}

variable "publish" {
  description = "Publish the port on 127.0.0.1 with an ephemeral host port."
  type        = bool
}

variable "cpu_shares" {
  description = "Relative CPU weight."
  type        = number

  validation {
    condition     = contains([256, 512, 1024], var.cpu_shares)
    error_message = "cpu_shares must be 256, 512 or 1024."
  }
}

variable "memory_mb" {
  description = "Memory limit in MiB."
  type        = number

  validation {
    condition     = contains([512, 1024, 2048], var.memory_mb)
    error_message = "memory_mb must be 512, 1024 or 2048."
  }
}

variable "environment" {
  description = "Plain environment variables."
  type        = map(string)

  validation {
    condition     = alltrue([for key in keys(var.environment) : can(regex("^[A-Za-z_][A-Za-z0-9_]*$", key))])
    error_message = "environment names must match ^[A-Za-z_][A-Za-z0-9_]*$."
  }
}

variable "secret_environment" {
  description = "Environment variables filled from secrets."
  type        = map(string)
  sensitive   = true

  validation {
    condition     = alltrue([for key in keys(var.secret_environment) : can(regex("^[A-Za-z_][A-Za-z0-9_]*$", key))])
    error_message = "secret environment names must match ^[A-Za-z_][A-Za-z0-9_]*$."
  }
}

variable "health_path" {
  description = "HTTP path for the health check. Starts with / and holds no shell metacharacters."
  type        = string

  validation {
    condition     = can(regex("^/[A-Za-z0-9._~/-]*$", var.health_path))
    error_message = "health_path must start with / and use only letters, digits, . _ ~ / and -."
  }
}

variable "health_interval_s" {
  description = "Seconds between health checks."
  type        = number

  validation {
    condition     = floor(var.health_interval_s) == var.health_interval_s && var.health_interval_s >= 1 && var.health_interval_s <= 300
    error_message = "health_interval_s must be an integer from 1 to 300."
  }
}

variable "health_timeout_s" {
  description = "Seconds before one health check times out."
  type        = number

  validation {
    condition     = floor(var.health_timeout_s) == var.health_timeout_s && var.health_timeout_s >= 1 && var.health_timeout_s <= 300
    error_message = "health_timeout_s must be an integer from 1 to 300."
  }
}

variable "health_start_period_s" {
  description = "Seconds the container may take to start before checks count."
  type        = number

  validation {
    condition     = floor(var.health_start_period_s) == var.health_start_period_s && var.health_start_period_s >= 0 && var.health_start_period_s <= 600
    error_message = "health_start_period_s must be an integer from 0 to 600."
  }
}

variable "labels" {
  description = "Ownership labels. One label block is created per key."
  type        = map(string)

  validation {
    condition     = alltrue([for key in keys(var.labels) : can(regex("^[a-z][a-z0-9._-]{0,62}$", key))])
    error_message = "label keys must match ^[a-z][a-z0-9._-]{0,62}$."
  }
}
