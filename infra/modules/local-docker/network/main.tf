resource "docker_network" "this" {
  name       = var.name
  driver     = "bridge"
  attachable = false

  dynamic "labels" {
    for_each = var.labels
    iterator = label
    content {
      label = label.key
      value = label.value
    }
  }
}
