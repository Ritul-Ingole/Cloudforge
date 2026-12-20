resource "docker_container" "this" {
  name                  = var.name
  image                 = var.image_id
  must_run              = true
  restart               = "unless-stopped"
  wait                  = false
  destroy_grace_seconds = 10
  cpu_shares            = var.cpu_shares
  memory                = var.memory_mb
  env = [
    "POSTGRES_DB=${var.database}",
    "POSTGRES_USER=${var.user}",
    "POSTGRES_PASSWORD=${var.password}",
  ]
  log_driver = "json-file"
  log_opts = {
    max-size = "10m"
    max-file = "2"
  }

  # Data lives in tmpfs: preview data is disposable (TERRAFORM_EXECUTION section 11).
  tmpfs = {
    "/var/lib/postgresql/data" = "rw,size=268435456"
  }

  networks_advanced {
    name    = var.network_name
    aliases = [var.alias]
  }

  healthcheck {
    test         = ["CMD-SHELL", "pg_isready -U ${var.user} -d ${var.database}"]
    interval     = "5s"
    timeout      = "3s"
    start_period = "20s"
    retries      = 5
  }

  dynamic "labels" {
    for_each = var.labels
    iterator = label
    content {
      label = label.key
      value = label.value
    }
  }
}
