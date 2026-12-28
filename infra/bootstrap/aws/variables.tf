variable "account_id" {
  description = "The AWS account ID of the sandbox (12 digits). The provider refuses any other account."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account ID."
  }
}

variable "region" {
  description = "The only region of the AWS path (AWS_ARCHITECTURE section 1)."
  type        = string
  default     = "ap-south-1"

  validation {
    condition     = var.region == "ap-south-1"
    error_message = "region must be ap-south-1."
  }
}

variable "worker_principal_arns" {
  description = "IAM role or user ARNs allowed to assume the provisioner role: the owner's SSO role (Mode S) or the worker task role (Mode D). Wildcards are rejected."
  type        = list(string)

  validation {
    condition     = length(var.worker_principal_arns) >= 1 && alltrue([for arn in var.worker_principal_arns : can(regex("^arn:aws:iam::[0-9]{12}:(role|user)/[^*]+$", arn))])
    error_message = "Provide at least one principal, and each must be an IAM role or user ARN (arn:aws:iam::<12 digits>:role/... or :user/...). Wildcards are not allowed."
  }
}

variable "budget_email" {
  description = "Address that receives the AWS Budget alerts."
  type        = string

  validation {
    condition     = can(regex("^[^@\\s]+@[^@\\s]+$", var.budget_email))
    error_message = "budget_email must be an email address."
  }
}

variable "budget_limit_usd" {
  description = "Monthly cost budget in USD. The owner may lower it."
  type        = number
  default     = 25

  validation {
    condition     = var.budget_limit_usd > 0
    error_message = "budget_limit_usd must be positive."
  }
}

variable "name_suffix" {
  description = "Suffix for the globally unique bucket names."
  type        = string
  default     = "aps1"
}
