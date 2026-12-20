output "container_id" {
  description = "ID of the Postgres container."
  value       = docker_container.this.id
}
