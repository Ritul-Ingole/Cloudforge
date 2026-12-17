import { describe, expect, it } from 'vitest';
import { AppError } from '@cloudforge/core';
import { COMPILER_VERSION, MODULE_CATALOG, type ModuleDef } from '../../src/index.js';

const byId = (id: string): ModuleDef => {
  const module = MODULE_CATALOG.modules.find((m) => m.id === id);
  if (!module) throw new Error(`no module ${id}`);
  return module;
};
const ofKind = (kind: ModuleDef['targetKind']) => MODULE_CATALOG.modules.filter((m) => m.targetKind === kind);

describe('MODULE_CATALOG', () => {
  it('has version 2026.12.1 and the compiler has version 1.0.0', () => {
    expect(MODULE_CATALOG.version).toBe('2026.12.1');
    expect(COMPILER_VERSION).toBe('1.0.0');
  });

  it('lists exactly the 8 modules of MODULE_CATALOG section 2, each once, at version 1.0.0', () => {
    const ids = MODULE_CATALOG.modules.map((m) => m.id);
    expect(ids).toEqual([
      'sim-network',
      'sim-container-service',
      'sim-postgres',
      'ld-network',
      'ld-container-service',
      'ld-postgres',
      'aws-env-base',
      'aws-ecs-env-task',
    ]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ofKind('simulated')).toHaveLength(3);
    expect(ofKind('local_docker')).toHaveLength(3);
    expect(ofKind('aws')).toHaveLength(2);
    for (const m of MODULE_CATALOG.modules) expect(m.version).toBe('1.0.0');
  });

  it('keeps scope and componentType consistent', () => {
    for (const m of MODULE_CATALOG.modules) {
      if (m.scope === 'environment') expect(m.componentType, m.id).toBeNull();
      else expect(m.componentType, m.id).not.toBeNull();
    }
  });

  it('gives simulated and local_docker one module per component type plus an environment network', () => {
    for (const kind of ['simulated', 'local_docker'] as const) {
      const modules = ofKind(kind);
      for (const type of ['container-service', 'postgres'] as const) {
        expect(
          modules.filter((m) => m.scope === 'component' && m.componentType === type),
          `${kind} ${type}`,
        ).toHaveLength(1);
      }
      expect(modules.filter((m) => m.scope === 'environment').map((m) => m.id)).toEqual([
        kind === 'simulated' ? 'sim-network' : 'ld-network',
      ]);
    }
  });

  it('gives aws no component modules and exactly the two environment modules (MODULE_CATALOG 2.3)', () => {
    const modules = ofKind('aws');
    expect(modules.filter((m) => m.scope === 'component')).toEqual([]);
    expect(modules.map((m) => m.id)).toEqual(['aws-env-base', 'aws-ecs-env-task']);
    expect(modules.every((m) => m.scope === 'environment')).toBe(true);
  });

  it('uses the documented source directories and none for simulated modules', () => {
    expect(ofKind('simulated').map((m) => m.source)).toEqual([null, null, null]);
    expect(ofKind('local_docker').map((m) => m.source)).toEqual([
      'infra/modules/local-docker/network',
      'infra/modules/local-docker/container-service',
      'infra/modules/local-docker/postgres',
    ]);
    expect(ofKind('aws').map((m) => m.source)).toEqual([
      'infra/modules/aws/env-base',
      'infra/modules/aws/ecs-env-task',
    ]);
  });

  it('names instances env for environment modules, task for the AWS task module, else the component', () => {
    expect(byId('sim-network').instanceName(null)).toBe('env');
    expect(byId('ld-network').instanceName(null)).toBe('env');
    expect(byId('aws-env-base').instanceName(null)).toBe('env');
    expect(byId('aws-ecs-env-task').instanceName(null)).toBe('task');
    for (const id of ['sim-container-service', 'sim-postgres', 'ld-container-service', 'ld-postgres']) {
      expect(byId(id).instanceName('api')).toBe('api');
      expect(() => byId(id).instanceName(null), id).toThrow(AppError);
    }
  });

  it('creates the documented resources with the documented flags', () => {
    const table = MODULE_CATALOG.modules.flatMap((m) =>
      m.creates.map((c) => [m.id, `${c.type}.${c.name}`, c.forEach, c.supportsLabels, c.replaceAllowed]),
    );
    expect(table).toEqual([
      ['sim-network', 'sim_network.this', null, true, false],
      ['sim-container-service', 'sim_container.this', null, true, true],
      ['sim-postgres', 'sim_postgres.this', null, true, true],
      ['ld-network', 'docker_network.this', null, true, false],
      ['ld-container-service', 'docker_container.this', null, true, true],
      ['ld-postgres', 'docker_container.this', null, true, true],
      ['aws-env-base', 'aws_security_group.this', null, true, false],
      ['aws-env-base', 'aws_vpc_security_group_ingress_rule.public', 'publicComponents', true, false],
      ['aws-env-base', 'aws_vpc_security_group_egress_rule.all', null, true, false],
      ['aws-env-base', 'aws_cloudwatch_log_group.this', null, true, false],
      ['aws-ecs-env-task', 'aws_ecs_task_definition.this', null, true, true],
      ['aws-ecs-env-task', 'aws_ecs_service.this', null, true, false],
    ]);
  });

  it('allows replacement only for the task definition among the AWS resources', () => {
    const replaceable = ofKind('aws').flatMap((m) =>
      m.creates.filter((c) => c.replaceAllowed).map((c) => c.type),
    );
    expect(replaceable).toEqual(['aws_ecs_task_definition']);
  });

  it('has the documented ready times and outputs', () => {
    expect(MODULE_CATALOG.modules.map((m) => [m.id, m.baselineReadySeconds])).toEqual([
      ['sim-network', 1],
      ['sim-container-service', 1],
      ['sim-postgres', 1],
      ['ld-network', 1],
      ['ld-container-service', 15],
      ['ld-postgres', 8],
      ['aws-env-base', 10],
      ['aws-ecs-env-task', 90],
    ]);
    expect(byId('ld-network').outputs).toEqual(['network_name', 'network_id']);
    expect(byId('ld-container-service').outputs).toEqual(['container_id', 'host_port']);
    expect(byId('ld-postgres').outputs).toEqual(['container_id']);
    expect(byId('aws-env-base').outputs).toEqual(['security_group_id', 'log_group_name']);
    expect(byId('aws-ecs-env-task').outputs).toEqual(['service_name', 'task_definition_arn']);
  });

  it('marks only secret_environment and password as sensitive inputs', () => {
    const sensitive = MODULE_CATALOG.modules.flatMap((m) =>
      m.inputs.filter((i) => i.sensitive).map((i) => `${m.id}.${i.name}`),
    );
    expect(sensitive).toEqual(['ld-container-service.secret_environment', 'ld-postgres.password']);
  });

  it('has the documented input names and only two optional inputs', () => {
    expect(byId('ld-network').inputs.map((i) => i.name)).toEqual(['name', 'labels']);
    expect(byId('ld-container-service').inputs.map((i) => i.name)).toEqual([
      'name',
      'image_id',
      'network_name',
      'alias',
      'port',
      'publish',
      'cpu_shares',
      'memory_mb',
      'environment',
      'secret_environment',
      'health_path',
      'health_interval_s',
      'health_timeout_s',
      'health_start_period_s',
      'labels',
    ]);
    expect(byId('ld-postgres').inputs.map((i) => i.name)).toEqual([
      'name',
      'image_id',
      'network_name',
      'alias',
      'cpu_shares',
      'memory_mb',
      'database',
      'user',
      'password',
      'labels',
    ]);
    expect(byId('aws-env-base').inputs.map((i) => i.name)).toEqual([
      'name_prefix',
      'vpc_id',
      'public_ports',
      'ingress_cidrs',
      'allow_public_internet',
      'log_retention_days',
      'tags',
    ]);
    expect(byId('aws-ecs-env-task').inputs.map((i) => i.name)).toEqual([
      'name_prefix',
      'cluster_arn',
      'subnet_ids',
      'security_group_id',
      'execution_role_arn',
      'task_cpu',
      'task_memory',
      'capacity_provider',
      'region',
      'log_group_name',
      'tags',
      'containers',
    ]);
    const optional = MODULE_CATALOG.modules.flatMap((m) =>
      m.inputs.filter((i) => !i.required).map((i) => i.name),
    );
    expect(optional).toEqual(['allow_public_internet', 'log_retention_days']);
  });

  it('has unique input names and unique created addresses inside each module', () => {
    for (const m of MODULE_CATALOG.modules) {
      const inputs = m.inputs.map((i) => i.name);
      expect(new Set(inputs).size, `${m.id} inputs`).toBe(inputs.length);
      const addresses = m.creates.map((c) => `${c.type}.${c.name}`);
      expect(new Set(addresses).size, `${m.id} creates`).toBe(addresses.length);
    }
  });

  it('only has digests for modules that have a source', () => {
    const withSource = new Set(MODULE_CATALOG.modules.filter((m) => m.source !== null).map((m) => m.id));
    for (const id of Object.keys(MODULE_CATALOG.contentDigests)) expect(withSource.has(id), id).toBe(true);
  });
});
