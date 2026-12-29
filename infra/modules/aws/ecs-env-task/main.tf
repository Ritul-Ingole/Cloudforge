locals {
  managed_tags = merge(var.tags, { "cloudforge.managed" = "true" })

  # Containers share the task network namespace, so health checks address localhost.
  container_definitions = [
    for c in var.containers : {
      name         = c.name
      image        = c.image
      essential    = true
      cpu          = c.cpu
      memory       = c.memory
      portMappings = [{ containerPort = c.port, protocol = "tcp" }]
      environment  = [for key in sort(keys(c.environment)) : { name = key, value = c.environment[key] }]
      secrets      = [for key in sort(keys(c.secrets)) : { name = key, valueFrom = c.secrets[key] }]
      healthCheck = {
        command     = c.health.kind == "postgres" ? ["CMD-SHELL", "pg_isready -h localhost -p ${c.port}"] : ["CMD-SHELL", "wget -q -O- http://localhost:${c.port}${c.health.path} || exit 1"]
        interval    = c.health.interval
        timeout     = c.health.timeout
        startPeriod = c.health.start_period
        retries     = 3
      }
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = var.log_group_name
          "awslogs-region"        = var.region
          "awslogs-stream-prefix" = c.name
        }
      }
      dependsOn = [for dep in c.depends_on : { containerName = dep, condition = "HEALTHY" }]
    }
  ]
}

resource "aws_ecs_task_definition" "this" {
  family                   = var.name_prefix
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = tostring(var.task_cpu)
  memory                   = tostring(var.task_memory)
  execution_role_arn       = var.execution_role_arn
  container_definitions    = jsonencode(local.container_definitions)
  tags                     = local.managed_tags

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }
}

resource "aws_ecs_service" "this" {
  name                               = var.name_prefix
  cluster                            = var.cluster_arn
  task_definition                    = aws_ecs_task_definition.this.arn
  desired_count                      = 1
  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100
  enable_ecs_managed_tags            = true
  propagate_tags                     = "SERVICE"
  wait_for_steady_state              = false
  tags                               = local.managed_tags

  capacity_provider_strategy {
    capacity_provider = var.capacity_provider
    weight            = 1
  }

  network_configuration {
    subnets          = var.subnet_ids
    security_groups  = [var.security_group_id]
    assign_public_ip = true
  }
}
