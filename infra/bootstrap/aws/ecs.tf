# Sandbox cluster (AWS_ARCHITECTURE section 3): Fargate and Fargate Spot, Container Insights off.

resource "aws_ecs_cluster" "sandbox" {
  name = local.cluster_name

  setting {
    name  = "containerInsights"
    value = "disabled"
  }
}

resource "aws_ecs_cluster_capacity_providers" "sandbox" {
  cluster_name       = aws_ecs_cluster.sandbox.name
  capacity_providers = ["FARGATE", "FARGATE_SPOT"]
}
