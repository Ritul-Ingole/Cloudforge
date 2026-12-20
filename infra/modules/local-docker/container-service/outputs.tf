output "container_id" {
  description = "ID of the container."
  value       = docker_container.this.id
}

output "host_port" {
  description = "Host port picked for the published port, or null when the port is not published."
  value       = try(docker_container.this.ports[0].external, null)
}
