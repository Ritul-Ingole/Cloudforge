resource "docker_container" "this" {
  name                  = var.name
  image                 = var.image_id
  must_run              = true
  restart               = "unless-stopped"
  wait                  = false
  destroy_grace_seconds = 10
  cpu_shares            = var.cpu_shares
  memory                = var.memory_mb
  env                   = sort([for key, value in merge(var.environment, var.secret_environment) : "${key}=${value}"])
  log_driver            = "json-file"
  log_opts = {
    max-size = "10m"
    max-file = "2"
  }

  networks_advanced {
    name    = var.network_name
    aliases = [var.alias]
  }

  dynamic "ports" {
    for_each = var.publish ? [var.port] : []
    content {
      internal = ports.value
      ip       = "127.0.0.1"
    }
  }

  healthcheck {
    test         = ["CMD-SHELL", "wget -qO- http://127.0.0.1:${var.port}${var.health_path} >/dev/null 2>&1 || exit 1"]
    interval     = "${var.health_interval_s}s"
    timeout      = "${var.health_timeout_s}s"
    start_period = "${var.health_start_period_s}s"
    retries      = 3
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
