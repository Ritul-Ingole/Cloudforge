output "security_group_id" {
  description = "Security group of the environment task."
  value       = aws_security_group.this.id
}

output "log_group_name" {
  description = "CloudWatch log group of the environment."
  value       = aws_cloudwatch_log_group.this.name
}
