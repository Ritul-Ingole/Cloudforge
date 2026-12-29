import { AppError } from '@cloudforge/core';
import type { ModuleCatalog, ModuleDef } from './types.js';

type Input = ModuleDef['inputs'][number];

const required = (name: string, type: string): Input => ({ name, type, required: true, sensitive: false });
const optional = (name: string, type: string): Input => ({ name, type, required: false, sensitive: false });
const sensitive = (name: string, type: string): Input => ({ name, type, required: true, sensitive: true });

/** Instance name of an environment module (`"env"`, or `"task"` for the AWS task module). */
const environmentInstance = (name: string) => () => name;

/** Instance name of a component module: the component name. */
const componentInstance = (moduleId: string) => (component: string | null) => {
  if (component === null) {
    throw new AppError('INTERNAL', `Module ${moduleId} needs a component name for its instance`);
  }
  return component;
};

const VERSION = '1.0.0';

/**
 * The closed set of modules CloudForge may use. Repositories and AI output cannot add to it.
 * Catalog `2026.12.3` (CF-084 reopen: ingress rules carry cloudforge.component); bump the version on any module or metadata change.
 *
 * @see docs/specs/MODULE_CATALOG.md
 */
export const MODULE_CATALOG: ModuleCatalog = {
  version: '2026.12.3',
  modules: [
    // 2.1 Simulated (no Terraform). The catalog gives only the created address and the ready time.
    // Inferred values, shared by the three modules:
    // - supportsLabels: true. TERRAFORM_EXECUTION section 8 says the simulator stores `labels` for every
    //   resource it writes, and COMPILER INV-5 requires ownership labels on every supportsLabels resource.
    // - replaceAllowed: mirrors the matching `ld-*` module (network no, container and postgres yes).
    // - inputs and outputs: none, because the simulator interprets the IR directly (TERRAFORM_EXECUTION section 8).
    {
      id: 'sim-network',
      version: VERSION,
      targetKind: 'simulated',
      scope: 'environment',
      componentType: null,
      source: null,
      instanceName: environmentInstance('env'),
      creates: [
        { type: 'sim_network', name: 'this', forEach: null, supportsLabels: true, replaceAllowed: false },
      ],
      inputs: [],
      outputs: [],
      baselineReadySeconds: 1,
    },
    {
      id: 'sim-container-service',
      version: VERSION,
      targetKind: 'simulated',
      scope: 'component',
      componentType: 'container-service',
      source: null,
      instanceName: componentInstance('sim-container-service'),
      creates: [
        { type: 'sim_container', name: 'this', forEach: null, supportsLabels: true, replaceAllowed: true },
      ],
      inputs: [],
      outputs: [],
      baselineReadySeconds: 1,
    },
    {
      id: 'sim-postgres',
      version: VERSION,
      targetKind: 'simulated',
      scope: 'component',
      componentType: 'postgres',
      source: null,
      instanceName: componentInstance('sim-postgres'),
      creates: [
        { type: 'sim_postgres', name: 'this', forEach: null, supportsLabels: true, replaceAllowed: true },
      ],
      inputs: [],
      outputs: [],
      baselineReadySeconds: 1,
    },

    // 2.2 Local Docker (provider kreuzwerker/docker ~> 4.5).
    {
      id: 'ld-network',
      version: VERSION,
      targetKind: 'local_docker',
      scope: 'environment',
      componentType: null,
      source: 'infra/modules/local-docker/network',
      instanceName: environmentInstance('env'),
      creates: [
        { type: 'docker_network', name: 'this', forEach: null, supportsLabels: true, replaceAllowed: false },
      ],
      inputs: [required('name', 'string'), required('labels', 'map(string)')],
      outputs: ['network_name', 'network_id'],
      baselineReadySeconds: 1,
    },
    {
      id: 'ld-container-service',
      version: VERSION,
      targetKind: 'local_docker',
      scope: 'component',
      componentType: 'container-service',
      source: 'infra/modules/local-docker/container-service',
      instanceName: componentInstance('ld-container-service'),
      creates: [
        { type: 'docker_container', name: 'this', forEach: null, supportsLabels: true, replaceAllowed: true },
      ],
      inputs: [
        required('name', 'string'),
        required('image_id', 'string'),
        required('network_name', 'string'),
        required('alias', 'string'),
        required('port', 'number'),
        required('publish', 'bool'),
        required('cpu_shares', 'number'),
        required('memory_mb', 'number'),
        required('environment', 'map(string)'),
        sensitive('secret_environment', 'map(string)'),
        required('health_path', 'string'),
        required('health_interval_s', 'number'),
        required('health_timeout_s', 'number'),
        required('health_start_period_s', 'number'),
        required('labels', 'map(string)'),
      ],
      outputs: ['container_id', 'host_port'],
      baselineReadySeconds: 15,
    },
    {
      id: 'ld-postgres',
      version: VERSION,
      targetKind: 'local_docker',
      scope: 'component',
      componentType: 'postgres',
      source: 'infra/modules/local-docker/postgres',
      instanceName: componentInstance('ld-postgres'),
      creates: [
        { type: 'docker_container', name: 'this', forEach: null, supportsLabels: true, replaceAllowed: true },
      ],
      inputs: [
        required('name', 'string'),
        required('image_id', 'string'),
        required('network_name', 'string'),
        required('alias', 'string'),
        required('cpu_shares', 'number'),
        required('memory_mb', 'number'),
        required('database', 'string'),
        required('user', 'string'),
        sensitive('password', 'string'),
        required('labels', 'map(string)'),
      ],
      outputs: ['container_id'],
      baselineReadySeconds: 8,
    },

    // 2.3 AWS (provider hashicorp/aws ~> 6.0). All resources support tags (supportsLabels).
    // replaceAllowed is true only for the task definition (a change creates a new revision).
    {
      id: 'aws-env-base',
      version: VERSION,
      targetKind: 'aws',
      scope: 'environment',
      componentType: null,
      source: 'infra/modules/aws/env-base',
      instanceName: environmentInstance('env'),
      creates: [
        {
          type: 'aws_security_group',
          name: 'this',
          forEach: null,
          supportsLabels: true,
          replaceAllowed: false,
        },
        {
          type: 'aws_vpc_security_group_ingress_rule',
          name: 'public',
          forEach: 'publicComponents',
          supportsLabels: true,
          replaceAllowed: false,
        },
        {
          type: 'aws_vpc_security_group_egress_rule',
          name: 'all',
          forEach: null,
          supportsLabels: true,
          replaceAllowed: false,
        },
        {
          type: 'aws_cloudwatch_log_group',
          name: 'this',
          forEach: null,
          supportsLabels: true,
          replaceAllowed: false,
        },
      ],
      inputs: [
        required('name_prefix', 'string'),
        required('vpc_id', 'string'),
        required('public_ports', 'map(number)'),
        required('ingress_cidrs', 'list(string)'),
        optional('allow_public_internet', 'bool'),
        optional('log_retention_days', 'number'),
        required('tags', 'map(string)'),
      ],
      outputs: ['security_group_id', 'log_group_name'],
      baselineReadySeconds: 10,
    },
    {
      id: 'aws-ecs-env-task',
      version: VERSION,
      targetKind: 'aws',
      scope: 'environment',
      componentType: null,
      source: 'infra/modules/aws/ecs-env-task',
      instanceName: environmentInstance('task'),
      creates: [
        {
          type: 'aws_ecs_task_definition',
          name: 'this',
          forEach: null,
          supportsLabels: true,
          replaceAllowed: true,
        },
        { type: 'aws_ecs_service', name: 'this', forEach: null, supportsLabels: true, replaceAllowed: false },
      ],
      inputs: [
        required('name_prefix', 'string'),
        required('cluster_arn', 'string'),
        required('subnet_ids', 'list(string)'),
        required('security_group_id', 'string'),
        required('execution_role_arn', 'string'),
        required('task_cpu', 'number'),
        required('task_memory', 'number'),
        required('capacity_provider', 'string'),
        required('region', 'string'),
        required('log_group_name', 'string'),
        required('tags', 'map(string)'),
        required('containers', 'list(object)'),
      ],
      outputs: ['service_name', 'task_definition_arn'],
      baselineReadySeconds: 90,
    },
  ],
  contentDigests: {
    // digests:start
    'aws-ecs-env-task': 'c2c7f0178dc5144ffd799efb7a3dc34d62c0d1c9ea25f001b4930ed2c7bcdd87',
    'aws-env-base': 'f5e91e1ba701b402a9f617ec95e4710ec24bb7ee13e30b5db9415168b61ddb84',
    'ld-container-service': '944af49259b69416188dec7fcf1c3c77d3bc06f7c1463d7e8a1dea1fe8b6d80b',
    'ld-network': '57ddf1567b1cb26b5b13fee8a94f84a23ff40d75de11651af29f2df0c2f666ce',
    'ld-postgres': '79b8786ccaa375766fab8e27c8f5dc7e4c4b17ca5ed5062df1e294b0a765dbe7',
    // digests:end
  },
};
