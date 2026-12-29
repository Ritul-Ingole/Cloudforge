variable "name_prefix" {
  description = "Resource name prefix of the environment (cf-<name>-<short>)."
  type        = string

  validation {
    condition     = can(regex("^cf-[a-z0-9-]{3,40}$", var.name_prefix))
    error_message = "name_prefix must match ^cf-[a-z0-9-]{3,40}$."
  }
}

variable "vpc_id" {
  description = "VPC of the bootstrap root."
  type        = string

  validation {
    condition     = can(regex("^vpc-[0-9a-f]{8,17}$", var.vpc_id))
    error_message = "vpc_id must be a VPC ID."
  }
}

variable "public_ports" {
  description = "Public component name to container port. Only public components appear here."
  type        = map(number)

  validation {
    condition     = alltrue([for port in values(var.public_ports) : port >= 1024 && port <= 65535])
    error_message = "Every public port must be from 1024 to 65535."
  }
}

variable "ingress_cidrs" {
  description = "Allowlisted IPv4 CIDRs for public ports."
  type        = list(string)

  validation {
    condition     = alltrue([for cidr in var.ingress_cidrs : can(cidrnetmask(cidr))])
    error_message = "Every ingress CIDR must be a valid IPv4 CIDR."
  }

  validation {
    condition     = !contains(var.ingress_cidrs, "0.0.0.0/0") || var.allow_public_internet
    error_message = "0.0.0.0/0 requires allow_public_internet = true."
  }
}

variable "allow_public_internet" {
  description = "Must be true before 0.0.0.0/0 may appear in ingress_cidrs."
  type        = bool
  default     = false
}

variable "log_retention_days" {
  description = "CloudWatch log retention for the environment log group."
  type        = number
  default     = 3

  validation {
    condition     = contains([1, 3, 5, 7], var.log_retention_days)
    error_message = "log_retention_days must be one of 1, 3, 5, 7."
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
