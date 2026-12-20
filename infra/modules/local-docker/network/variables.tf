variable "name" {
  description = "Docker network name."
  type        = string

  validation {
    condition     = can(regex("^cf-[a-z0-9-]{3,40}$", var.name))
    error_message = "name must match ^cf-[a-z0-9-]{3,40}$."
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
