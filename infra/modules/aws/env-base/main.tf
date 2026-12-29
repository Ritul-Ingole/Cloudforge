locals {
  # Every resource below gets this map, so cloudforge.managed = "true" is set at creation. The IAM policy
  # (infra/bootstrap/aws) allows creation only with that request tag.
  managed_tags = merge(var.tags, { "cloudforge.managed" = "true" })
}

resource "aws_security_group" "this" {
  name        = var.name_prefix
  description = "CloudForge environment ${var.name_prefix}"
  vpc_id      = var.vpc_id
  tags        = local.managed_tags
}

resource "aws_vpc_security_group_ingress_rule" "public" {
  for_each = { for pair in setproduct(keys(var.public_ports), var.ingress_cidrs) : "${pair[0]}|${pair[1]}" => pair }

  security_group_id = aws_security_group.this.id
  cidr_ipv4         = each.value[1]
  from_port         = var.public_ports[each.value[0]]
  to_port           = var.public_ports[each.value[0]]
  ip_protocol       = "tcp"
  # The component tag lets the observer map a public port to its component (endpoints, IR addresses).
  tags = merge(local.managed_tags, { "cloudforge.component" = each.value[0] })
}

# Egress is open so that tasks can pull images from ECR and write logs without a NAT gateway.
resource "aws_vpc_security_group_egress_rule" "all" {
  security_group_id = aws_security_group.this.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
  tags              = local.managed_tags
}

resource "aws_cloudwatch_log_group" "this" {
  name              = "/cloudforge/${var.name_prefix}"
  retention_in_days = var.log_retention_days
  tags              = local.managed_tags
}
