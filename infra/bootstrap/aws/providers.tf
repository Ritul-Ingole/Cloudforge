provider "aws" {
  region              = var.region
  allowed_account_ids = [var.account_id]

  default_tags {
    tags = {
      "cloudforge.managed"   = "true"
      "cloudforge.component" = "bootstrap"
    }
  }
}
