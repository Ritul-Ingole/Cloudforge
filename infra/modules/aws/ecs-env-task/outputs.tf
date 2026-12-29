output "service_name" {
  description = "ECS service of the environment."
  value       = aws_ecs_service.this.name
}

output "task_definition_arn" {
  description = "Task definition revision of the environment."
  value       = aws_ecs_task_definition.this.arn
}
