import type { Issue } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { NormalizedComponent } from '@cloudforge/spec';
import type { ModuleDef } from '../catalog/types.js';
import { connectionValue, generatedPasswordKey } from '../connections.js';
import { naming, ownershipLabels, resourceName } from '../naming.js';
import { SIZE_TABLE } from '../profiles.js';
import { buildRef, imageRef, moduleOutput, postgresImage, secretKeyRef } from '../types.js';
import type {
  CandidateShell,
  CompileInput,
  EnvironmentIR,
  IRResource,
  ResolvedGraph,
  SecretEnvEntry,
} from '../types.js';
import { compareUtf8 } from './resolve.js';

const MAX_RESOURCES = 40;
/** Health defaults of ENV_SPEC section 6, used for the Postgres container of the aws task. */
const POSTGRES_HEALTH = { kind: 'postgres', path: '', interval: 5, timeout: 3, start_period: 20 } as const;

type Inputs = Record<string, unknown>;
type Instance = EnvironmentIR['moduleInstances'][number];

/** Object with its keys inserted in code-point order, so JSON output is stable. */
function sortedRecord<T>(entries: [string, T][]): Record<string, T> {
  return Object.fromEntries([...entries].sort(([a], [b]) => compareUtf8(a, b)));
}

type Env = { environment: Record<string, string>; secrets: SecretEnvEntry[] };

/**
 * Plain and secret environment of a component. Literal values and plain connection values go to
 * `environment`; `secretRef` values and the Postgres password or connection URL go to `secrets`
 * as `{ name, secretKey }`, never to `environment`.
 */
function buildEnv(
  c: NormalizedComponent,
  byName: ReadonlyMap<string, NormalizedComponent>,
  kind: CompileInput['target']['kind'],
  orgSecrets: Map<string, string>,
): Env {
  const environment: [string, string][] = [];
  const secrets: SecretEnvEntry[] = [];
  for (const entry of c.env) {
    const source = entry.source;
    if (source.kind === 'value') {
      environment.push([entry.name, source.value]);
    } else if (source.kind === 'secretRef') {
      const secretKey = `org:${source.secret}`;
      orgSecrets.set(secretKey, source.secret);
      secrets.push({ name: entry.name, secretKey });
    } else {
      const target = byName.get(source.component);
      if (target === undefined) {
        throw new AppError(
          'INTERNAL',
          `expand: "${c.name}" refers to unknown component "${source.component}"`,
        );
      }
      const value = connectionValue(kind, target, source.output, { component: c.name, envVar: entry.name });
      if ('plain' in value) environment.push([entry.name, value.plain]);
      else secrets.push({ name: entry.name, secretKey: value.secretKey });
    }
  }
  return {
    environment: sortedRecord(environment),
    secrets: secrets.sort((a, b) => compareUtf8(a.name, b.name)),
  };
}

function httpHealth(c: NormalizedComponent) {
  if (c.healthCheck.kind !== 'http') {
    throw new AppError('INTERNAL', `expand: container "${c.name}" has no http health check`);
  }
  return c.healthCheck;
}

/**
 * Stage 6: expands the catalog modules of the target kind into the environment IR: module instances
 * with their inputs, sorted resources, ownership labels and the secrets to materialize. The IR holds
 * placeholders and secret keys only, never an image id, digest or secret value (see the marker types
 * in `types.ts`). More than 40 resources gives `compile.too_many_resources`.
 *
 * @see docs/specs/COMPILER.md#7-stage-6-module-expansion-to-ir
 */
export function expandStage(
  input: CompileInput,
  graph: ResolvedGraph,
  shell: CandidateShell,
): { ok: true; ir: EnvironmentIR } | { ok: false; issues: Issue[] } {
  const { spec, target, catalog } = input;
  const kind = target.kind;
  const byName = new Map(spec.components.map((c) => [c.name, c]));
  const ordered = graph.order.map((name) => {
    const c = byName.get(name);
    if (c === undefined) throw new AppError('INTERNAL', `expand: order lists unknown component "${name}"`);
    return c;
  });

  const { prefix, envShort } = naming(input.environment);
  const labelCtx = {
    organizationId: input.organizationId,
    environmentId: input.environment.id,
    catalogVersion: catalog.version,
  };
  const envLabels = ownershipLabels(labelCtx);
  const orgSecrets = new Map<string, string>();
  const dependenciesOf = (name: string) =>
    [...new Set(graph.edges.filter((e) => e.from === name).map((e) => e.to))].sort(compareUtf8);
  const sizeOf = (name: string) => SIZE_TABLE[shell.resolvedSizes[name] ?? 'xs'];
  const publicContainers = ordered
    .filter((c) => c.type === 'container-service' && c.expose === 'public')
    .map((c) => c.name)
    .sort(compareUtf8);

  const awsConfig = () => {
    if (target.config.kind !== 'aws') throw new AppError('INTERNAL', 'expand: aws target without aws config');
    return target.config;
  };

  // Inputs per module id. Module input names are those of MODULE_CATALOG section 2.
  const environmentInputs = (module: ModuleDef): Inputs => {
    switch (module.id) {
      case 'sim-network':
        return {};
      case 'ld-network':
        return { name: prefix, labels: envLabels };
      case 'aws-env-base': {
        const config = awsConfig();
        return {
          name_prefix: prefix,
          vpc_id: config.vpcId,
          public_ports: sortedRecord(publicContainers.map((n) => [n, byName.get(n)?.port ?? 0])),
          ingress_cidrs: [...config.ingressCidrs],
          allow_public_internet: config.allowPublicInternet,
          log_retention_days: config.logRetentionDays,
          tags: envLabels,
        };
      }
      case 'aws-ecs-env-task': {
        const config = awsConfig();
        if (shell.aws === null) throw new AppError('INTERNAL', 'expand: aws candidate without task size');
        return {
          name_prefix: prefix,
          cluster_arn: config.clusterArn,
          subnet_ids: [...config.subnetIds],
          security_group_id: moduleOutput('env', 'security_group_id'),
          execution_role_arn: config.executionRoleArn,
          task_cpu: shell.aws.taskCpu,
          task_memory: shell.aws.taskMemory,
          capacity_provider: shell.aws.capacityProvider,
          region: spec.region,
          log_group_name: moduleOutput('env', 'log_group_name'),
          tags: envLabels,
          containers: ordered.map((c) => awsContainer(c)),
        };
      }
      default:
        throw new AppError('INTERNAL', `expand: no input builder for module ${module.id}`);
    }
  };

  const awsContainer = (c: NormalizedComponent) => {
    const size = sizeOf(c.name);
    const dependsOn = dependenciesOf(c.name);
    if (c.type === 'postgres' && c.postgres !== null) {
      return {
        name: c.name,
        image: postgresImage(c.name),
        cpu: size.cpuUnits,
        memory: size.memoryMiB,
        port: c.port,
        environment: sortedRecord([
          ['POSTGRES_DB', c.postgres.database],
          ['POSTGRES_USER', c.postgres.user],
        ]),
        secrets: [{ name: 'POSTGRES_PASSWORD', secretKey: generatedPasswordKey(c.name) }],
        health: { ...POSTGRES_HEALTH },
        depends_on: dependsOn,
      };
    }
    const env = buildEnv(c, byName, kind, orgSecrets);
    const health = httpHealth(c);
    return {
      name: c.name,
      image: c.build ? buildRef(c.name) : imageRef(c.image ?? ''),
      cpu: size.cpuUnits,
      memory: size.memoryMiB,
      port: c.port,
      environment: env.environment,
      secrets: env.secrets,
      health: {
        kind: 'http',
        path: health.path,
        interval: health.intervalSeconds,
        timeout: health.timeoutSeconds,
        start_period: health.startPeriodSeconds,
      },
      depends_on: dependsOn,
    };
  };

  const componentInputs = (module: ModuleDef, c: NormalizedComponent): Inputs => {
    const labels = ownershipLabels(labelCtx, c.name);
    const size = sizeOf(c.name);
    switch (module.id) {
      case 'sim-container-service':
      case 'sim-postgres':
        // The simulator interprets the IR directly: it derives resource labels from ir.labels plus the
        // component of the module instance (TERRAFORM_EXECUTION section 8, COMPILER INV-5).
        return {};
      case 'ld-container-service': {
        const env = buildEnv(c, byName, kind, orgSecrets);
        const health = httpHealth(c);
        return {
          name: resourceName(prefix, c.name),
          image_id: c.build ? buildRef(c.name) : imageRef(c.image ?? ''),
          network_name: moduleOutput('env', 'network_name'),
          alias: c.name,
          port: c.port,
          publish: c.expose === 'public',
          cpu_shares: size.cpuUnits,
          memory_mb: size.memoryMiB,
          environment: env.environment,
          secret_environment: env.secrets,
          health_path: health.path,
          health_interval_s: health.intervalSeconds,
          health_timeout_s: health.timeoutSeconds,
          health_start_period_s: health.startPeriodSeconds,
          labels,
        };
      }
      case 'ld-postgres': {
        if (c.postgres === null)
          throw new AppError('INTERNAL', `expand: postgres "${c.name}" has no postgres block`);
        return {
          name: resourceName(prefix, c.name),
          image_id: postgresImage(c.name),
          network_name: moduleOutput('env', 'network_name'),
          alias: c.name,
          cpu_shares: size.cpuUnits,
          memory_mb: size.memoryMiB,
          database: c.postgres.database,
          user: c.postgres.user,
          password: secretKeyRef(generatedPasswordKey(c.name)),
          labels,
        };
      }
      default:
        throw new AppError('INTERNAL', `expand: no input builder for module ${module.id}`);
    }
  };

  // Instances: environment modules first, then one instance per component (none on aws, where the
  // single task module consumes all components).
  const instances: Instance[] = [];
  const modulesOfKind = catalog.modules.filter((m) => m.targetKind === kind);
  for (const module of modulesOfKind.filter((m) => m.scope === 'environment')) {
    instances.push({
      instance: module.instanceName(null),
      moduleId: module.id,
      moduleVersion: module.version,
      component: null,
      inputs: environmentInputs(module),
    });
  }
  const unsupported: Issue[] = [];
  const componentModules = modulesOfKind.filter((m) => m.scope === 'component');
  if (componentModules.length > 0) {
    ordered.forEach((c) => {
      const module = componentModules.find((m) => m.componentType === c.type);
      if (module === undefined) {
        const index = [...spec.components]
          .sort((a, b) => compareUtf8(a.name, b.name))
          .findIndex((x) => x.name === c.name);
        unsupported.push({
          code: 'compile.unsupported_component_type',
          message: `${c.type} components are not available on ${kind} targets.`,
          severity: 'error',
          path: `/spec/components/${String(index)}/type`,
          meta: { component: c.name, type: c.type, targetKind: kind },
        });
        return;
      }
      instances.push({
        instance: module.instanceName(c.name),
        moduleId: module.id,
        moduleVersion: module.version,
        component: c.name,
        inputs: componentInputs(module, c),
        dependsOn: dependenciesOf(c.name),
      });
    });
  }
  if (unsupported.length > 0) return { ok: false, issues: unsupported };
  instances.sort((a, b) => compareUtf8(a.instance, b.instance));

  const cidrs = target.config.kind === 'aws' ? [...target.config.ingressCidrs].sort(compareUtf8) : [];
  const resources: IRResource[] = [];
  for (const instance of instances) {
    const module = catalog.modules.find((m) => m.id === instance.moduleId);
    if (module === undefined) throw new AppError('INTERNAL', `expand: module ${instance.moduleId} vanished`);
    for (const created of module.creates) {
      resources.push({
        address: `module.${instance.instance}.${created.type}.${created.name}`,
        type: created.type,
        moduleInstance: instance.instance,
        moduleId: module.id,
        moduleVersion: module.version,
        component: instance.component,
        expectedAction: input.action === 'create' ? 'create' : 'update_or_noop',
        replaceAllowed: created.replaceAllowed,
        ...(created.forEach === 'publicComponents'
          ? {
              forEachKeys: publicContainers
                .flatMap((n) => cidrs.map((cidr) => `${n}|${cidr}`))
                .sort(compareUtf8),
            }
          : {}),
      });
    }
  }
  if (resources.length > MAX_RESOURCES) {
    return {
      ok: false,
      issues: [
        {
          code: 'compile.too_many_resources',
          message: `The plan has ${String(resources.length)} resources; the limit is ${String(MAX_RESOURCES)}.`,
          severity: 'error',
          path: '/spec/components',
          meta: { count: resources.length, limit: MAX_RESOURCES },
        },
      ],
    };
  }
  resources.sort((a, b) => compareUtf8(a.address, b.address));

  // Secrets to store: org secrets that are referenced, and the generated Postgres passwords. Connection
  // URLs (`env:conn-...`) are composed at apply time and never stored.
  const secrets = new Map<string, { secretKey: string; kind: 'org' | 'generated'; name: string }>();
  for (const [secretKey, name] of orgSecrets) secrets.set(secretKey, { secretKey, kind: 'org', name });
  for (const c of ordered) {
    if (c.type !== 'postgres') continue;
    const secretKey = generatedPasswordKey(c.name);
    secrets.set(secretKey, { secretKey, kind: 'generated', name: `pg-${c.name}-password` });
  }

  return {
    ok: true,
    ir: {
      target: { kind, name: target.name, region: spec.region },
      naming: { prefix, envShort },
      labels: envLabels,
      moduleInstances: instances,
      resources,
      secretsToMaterialize: [...secrets.values()].sort((a, b) => compareUtf8(a.secretKey, b.secretKey)),
    },
  };
}
