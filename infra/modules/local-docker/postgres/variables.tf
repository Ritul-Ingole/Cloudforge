variable "name" {
  description = "Container name."
  type        = string

  validation {
    condition     = can(regex("^cf-[a-z0-9-]{3,55}$", var.name))
    error_message = "name must match ^cf-[a-z0-9-]{3,55}$."
  }
}

variable "image_id" {
  description = "Local Postgres image ID (sha256 digest)."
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

variable "database" {
  description = "Database created at first start."
  type        = string

  validation {
    condition     = can(regex("^[a-z_][a-z0-9_]{0,62}$", var.database))
    error_message = "database must match ^[a-z_][a-z0-9_]{0,62}$."
  }
}

variable "user" {
  description = "Database user created at first start."
  type        = string

  validation {
    condition     = can(regex("^[a-z_][a-z0-9_]{0,62}$", var.user))
    error_message = "user must match ^[a-z_][a-z0-9_]{0,62}$."
  }
}

variable "password" {
  description = "Database password, filled from a generated secret."
  type        = string
  sensitive   = true
}

variable "labels" {
  description = "Ownership labels. One label block is created per key."
  type        = map(string)

  validation {
    condition     = alltrue([for key in keys(var.labels) : can(regex("^[a-z][a-z0-9._-]{0,62}$", key))])
    error_message = "label keys must match ^[a-z][a-z0-9._-]{0,62}$."
  }
}
