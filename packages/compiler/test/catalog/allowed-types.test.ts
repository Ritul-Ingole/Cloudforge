import { describe, expect, it } from 'vitest';
import { TARGET_KINDS, type TargetKind } from '@cloudforge/contracts';
import { MODULE_CATALOG, allowedResourceTypes } from '../../src/index.js';

// Copied from docs/specs/MODULE_CATALOG.md section 3 (execution policy X-RESOURCE-TYPES).
const SECTION_3: Record<TargetKind, string[]> = {
  simulated: ['sim_network', 'sim_container', 'sim_postgres'],
  local_docker: ['docker_network', 'docker_container'],
  aws: [
    'aws_security_group',
    'aws_vpc_security_group_ingress_rule',
    'aws_vpc_security_group_egress_rule',
    'aws_cloudwatch_log_group',
    'aws_ecs_task_definition',
    'aws_ecs_service',
  ],
};

describe('allowedResourceTypes', () => {
  it.each(TARGET_KINDS)('equals MODULE_CATALOG section 3 for %s', (kind) => {
    expect(allowedResourceTypes(kind)).toEqual(SECTION_3[kind]);
  });

  it('covers every target kind in the contracts enum and no other', () => {
    expect(Object.keys(SECTION_3).sort()).toEqual([...TARGET_KINDS].sort());
  });

  it('is the union of creates[].type of the modules of that kind, without duplicates', () => {
    for (const kind of TARGET_KINDS) {
      const union = new Set(
        MODULE_CATALOG.modules
          .filter((m) => m.targetKind === kind)
          .flatMap((m) => m.creates.map((c) => c.type)),
      );
      const result = allowedResourceTypes(kind);
      expect(new Set(result)).toEqual(union);
      expect(result).toHaveLength(union.size);
    }
  });

  it('fails when a module creates a type that section 3 does not allow', () => {
    for (const module of MODULE_CATALOG.modules) {
      for (const created of module.creates) {
        expect(SECTION_3[module.targetKind], `${module.id} creates ${created.type}`).toContain(created.type);
      }
    }
  });

  it('returns a new array on each call so callers cannot change the allow-list', () => {
    const first = allowedResourceTypes('aws');
    first.push('aws_s3_bucket');
    expect(allowedResourceTypes('aws')).not.toContain('aws_s3_bucket');
  });
});
