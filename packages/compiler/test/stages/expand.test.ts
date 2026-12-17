import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { TARGET_KINDS } from '@cloudforge/contracts';
import type { NormalizedComponent, NormalizedSpec } from '@cloudforge/spec';
import { MODULE_CATALOG } from '../../src/index.js';
import { PLANNING_PROFILES } from '../../src/profiles.js';
import { buildCandidateShell } from '../../src/stages/candidates.js';
import { expandStage } from '../../src/stages/expand.js';
import { resolveStage } from '../../src/stages/resolve.js';
import type { EnvironmentIR } from '../../src/types.js';
import { assertProperty, component, fixtureSpec, ref, secret, specOf } from './helpers.js';
import { ENV, ORG_ID, compileInput, expandIr } from './inputs.js';

const addresses = (ir: EnvironmentIR) => ir.resources.map((r) => r.address);
const instance = (ir: EnvironmentIR, name: string) => {
  const found = ir.moduleInstances.find((i) => i.instance === name);
  if (!found) throw new Error(`no instance ${name}`);
  return found;
};
const required = (component?: string) => ({
  'cloudforge.catalog': '2026.12.1',
  'cloudforge.env': ENV.id,
  'cloudforge.managed': 'true',
  'cloudforge.org': ORG_ID,
  ...(component === undefined ? {} : { 'cloudforge.component': component }),
});

describe('expandStage: worked example (COMPILER section 11, demo-notes on local_docker)', () => {
  const spec = fixtureSpec('notes-local.yaml');
  const ir = expandIr(compileInput(spec, 'local_docker'));

  it('T-CMP-06: has exactly the four documented resource addresses, sorted', () => {
    expect(addresses(ir)).toEqual([
      'module.api.docker_container.this',
      'module.db.docker_container.this',
      'module.env.docker_network.this',
      'module.web.docker_container.this',
    ]);
    expect(ir.resources.every((r) => r.expectedAction === 'create')).toBe(true);
    expect(ir.resources.find((r) => r.moduleInstance === 'env')).toMatchObject({
      replaceAllowed: false,
      component: null,
    });
    expect(ir.resources.find((r) => r.moduleInstance === 'api')).toMatchObject({
      replaceAllowed: true,
      component: 'api',
      moduleId: 'ld-container-service',
    });
  });

  it('T-CMP-06: materializes only the generated Postgres password env:pg-db-password', () => {
    expect(ir.secretsToMaterialize).toEqual([
      { secretKey: 'env:pg-db-password', kind: 'generated', name: 'pg-db-password' },
    ]);
  });

  it('T-CMP-06: api receives DATABASE_URL as a secret reference; web gets API_URL as plain http://api:8080', () => {
    const api = instance(ir, 'api').inputs;
    expect(api['secret_environment']).toEqual([
      { name: 'DATABASE_URL', secretKey: 'env:conn-api-DATABASE_URL' },
    ]);
    expect(api['environment']).toEqual({});
    const web = instance(ir, 'web').inputs;
    expect(web['environment']).toEqual({ API_URL: 'http://api:8080' });
    expect(web['secret_environment']).toEqual([]);
    expect(web).toMatchObject({ publish: true, port: 3000 });
    expect(api).toMatchObject({ publish: false, port: 8080, health_path: '/healthz', alias: 'api' });
  });

  it('T-CMP-06: names, sizes and placeholders of the module inputs', () => {
    const { prefix } = ir.naming;
    expect(prefix).toMatch(/^cf-notes-preview-[0-9a-f]{6}$/);
    expect(instance(ir, 'env').inputs).toEqual({ name: prefix, labels: ir.labels });
    expect(instance(ir, 'db').inputs).toMatchObject({
      name: `${prefix}-db`,
      image_id: { $postgresImage: 'db' },
      network_name: { $moduleOutput: 'env.network_name' },
      password: { $secretKey: 'env:pg-db-password' },
      database: 'notes',
      user: 'notes',
      cpu_shares: 256,
      memory_mb: 512,
    });
    expect(instance(ir, 'api').inputs).toMatchObject({
      image_id: { $buildRef: 'api' },
      cpu_shares: 256,
      memory_mb: 512,
    });
    expect(instance(ir, 'db').inputs).not.toHaveProperty('publish');
  });

  it('T-CMP-06: records the components each instance depends on, and none for the environment instance', () => {
    expect(instance(ir, 'web').dependsOn).toEqual(['api']);
    expect(instance(ir, 'api').dependsOn).toEqual(['db']);
    expect(instance(ir, 'db').dependsOn).toEqual([]);
    expect(instance(ir, 'env')).not.toHaveProperty('dependsOn');
    expect(ir.moduleInstances.map((i) => i.instance)).toEqual(['api', 'db', 'env', 'web']);
  });

  it('uses the balanced profile sizes and the update action', () => {
    const balanced = expandIr(compileInput(spec, 'local_docker', { action: 'update' }), 'balanced');
    expect(instance(balanced, 'api').inputs).toMatchObject({ cpu_shares: 512, memory_mb: 1024 });
    expect(balanced.resources.every((r) => r.expectedAction === 'update_or_noop')).toBe(true);
  });

  it('sets target and ir.labels', () => {
    expect(ir.target).toEqual({ kind: 'local_docker', name: 'local', region: null });
    expect(ir.labels).toEqual(required());
  });
});

describe('expandStage: other targets', () => {
  it('T-CMP-06: simulated has the sim_* resources, empty instance inputs and component names on instances', () => {
    const ir = expandIr(compileInput(fixtureSpec('notes-local.yaml'), 'simulated'));
    expect(addresses(ir)).toEqual([
      'module.api.sim_container.this',
      'module.db.sim_postgres.this',
      'module.env.sim_network.this',
      'module.web.sim_container.this',
    ]);
    expect(ir.moduleInstances.every((i) => Object.keys(i.inputs).length === 0)).toBe(true);
    expect(ir.moduleInstances.map((i) => i.component)).toEqual(['api', 'db', null, 'web']);
    expect(Object.keys(ir.labels).sort()).toEqual(Object.keys(required()).sort());
  });

  describe('aws (demo-notes)', () => {
    const spec = fixtureSpec('notes-aws.yaml');
    const ir = expandIr(compileInput(spec, 'aws'));

    it('T-CMP-06: has the six env and task resources with the expected for_each keys and replacement flags', () => {
      expect(ir.resources.map((r) => [r.address, r.replaceAllowed, r.forEachKeys ?? null])).toEqual([
        ['module.env.aws_cloudwatch_log_group.this', false, null],
        ['module.env.aws_security_group.this', false, null],
        ['module.env.aws_vpc_security_group_egress_rule.all', false, null],
        ['module.env.aws_vpc_security_group_ingress_rule.public', false, ['web|203.0.113.4/32']],
        ['module.task.aws_ecs_service.this', false, null],
        ['module.task.aws_ecs_task_definition.this', true, null],
      ]);
      expect(ir.moduleInstances.map((i) => i.instance)).toEqual(['env', 'task']);
      expect(ir.target).toEqual({ kind: 'aws', name: 'aws-sandbox', region: 'ap-south-1' });
    });

    it('T-CMP-06: env module inputs come from the target config; only public containers are public ports', () => {
      expect(instance(ir, 'env').inputs).toMatchObject({
        name_prefix: ir.naming.prefix,
        vpc_id: 'vpc-0123456789abcdef0',
        public_ports: { web: 3000 },
        ingress_cidrs: ['203.0.113.4/32'],
        allow_public_internet: false,
        log_retention_days: 3,
        tags: ir.labels,
      });
    });

    it('T-CMP-07: task module gets the first fitting task size and the profile capacity', () => {
      // 3 xs components: 768 CPU and 1536 MiB give 1024 / 2048.
      expect(instance(ir, 'task').inputs).toMatchObject({
        task_cpu: 1024,
        task_memory: 2048,
        capacity_provider: 'FARGATE_SPOT',
        region: 'ap-south-1',
        security_group_id: { $moduleOutput: 'env.security_group_id' },
        log_group_name: { $moduleOutput: 'env.log_group_name' },
        cluster_arn: 'arn:aws:ecs:ap-south-1:123456789012:cluster/cf',
        subnet_ids: ['subnet-01234567', 'subnet-89abcdef'],
      });
      const balanced = expandIr(compileInput(spec, 'aws'), 'balanced');
      expect(instance(balanced, 'task').inputs).toMatchObject({
        task_cpu: 2048,
        task_memory: 4096,
        capacity_provider: 'FARGATE',
      });
    });

    it('T-CMP-06: containers use localhost URLs, secret references and postgres as a container', () => {
      const containers = instance(ir, 'task').inputs['containers'] as Record<string, unknown>[];
      expect(containers.map((c) => c['name'])).toEqual(['db', 'api', 'web']);
      expect(containers[0]).toMatchObject({
        image: { $postgresImage: 'db' },
        environment: { POSTGRES_DB: 'notes', POSTGRES_USER: 'notes' },
        secrets: [{ name: 'POSTGRES_PASSWORD', secretKey: 'env:pg-db-password' }],
        health: { kind: 'postgres' },
        depends_on: [],
      });
      expect(containers[1]).toMatchObject({
        image: { $buildRef: 'api' },
        secrets: [{ name: 'DATABASE_URL', secretKey: 'env:conn-api-DATABASE_URL' }],
        environment: {},
        depends_on: ['db'],
        health: { kind: 'http', path: '/healthz' },
      });
      expect(containers[2]).toMatchObject({
        environment: { API_URL: 'http://localhost:8080' },
        depends_on: ['api'],
        port: 3000,
      });
      expect(ir.secretsToMaterialize.map((s) => s.secretKey)).toEqual(['env:pg-db-password']);
    });

    it('T-CMP-06: ingress keys are <component>|<cidr> for each public component and CIDR from the target config', () => {
      const two = compileInput(spec, 'aws');
      two.target.config = {
        ...(two.target.config as object),
        ingressCidrs: ['203.0.113.4/32', '198.51.100.0/24'],
      } as typeof two.target.config;
      const keys = expandIr(two).resources.find(
        (r) => r.type === 'aws_vpc_security_group_ingress_rule',
      )?.forEachKeys;
      expect(keys).toEqual(['web|198.51.100.0/24', 'web|203.0.113.4/32']);
    });
  });
});

describe('expandStage: environment variables and secrets', () => {
  const db = component('db', { type: 'postgres' });
  const spec = specOf([
    db,
    component('api', {
      env: [
        ref('PW', 'db', 'password'),
        ref('URL', 'db', 'connectionUrl'),
        ref('HOST', 'db', 'host'),
        ref('PORT', 'db', 'port'),
        ref('DB', 'db', 'database'),
        ref('USER', 'db', 'user'),
        secret('STRIPE', 'stripe-key'),
        secret('STRIPE_COPY', 'stripe-key'),
        { name: 'MODE', source: { kind: 'value', value: 'prod' } },
      ],
    }),
  ]);

  it('T-CMP-06: a password or connectionUrl reference goes to secret_environment, never to environment (local_docker)', () => {
    const inputs = instance(
      expandIr(compileInput(spec, 'local_docker', { availableSecretNames: ['stripe-key'] })),
      'api',
    ).inputs;
    expect(inputs['environment']).toEqual({ DB: 'app', HOST: 'db', MODE: 'prod', PORT: '5432', USER: 'app' });
    expect(inputs['secret_environment']).toEqual([
      { name: 'PW', secretKey: 'env:pg-db-password' },
      { name: 'STRIPE', secretKey: 'org:stripe-key' },
      { name: 'STRIPE_COPY', secretKey: 'org:stripe-key' },
      { name: 'URL', secretKey: 'env:conn-api-URL' },
    ]);
  });

  it('T-CMP-06: the same routing holds for the aws container', () => {
    const containers = instance(
      expandIr(compileInput({ ...spec, target: 'aws-sandbox', region: 'ap-south-1' }, 'aws')),
      'task',
    ).inputs['containers'] as {
      name: string;
      environment: Record<string, string>;
      secrets: { name: string }[];
    }[];
    const api = containers.find((c) => c.name === 'api');
    expect(Object.keys(api?.environment ?? {})).toEqual(['DB', 'HOST', 'MODE', 'PORT', 'USER']);
    expect(api?.environment['HOST']).toBe('localhost');
    expect(api?.secrets.map((s) => s.name)).toEqual(['PW', 'STRIPE', 'STRIPE_COPY', 'URL']);
  });

  it('T-CMP-06: stores a referenced org secret once and never stores connection URLs', () => {
    const ir = expandIr(compileInput(spec, 'local_docker', { availableSecretNames: ['stripe-key'] }));
    expect(ir.secretsToMaterialize).toEqual([
      { secretKey: 'env:pg-db-password', kind: 'generated', name: 'pg-db-password' },
      { secretKey: 'org:stripe-key', kind: 'org', name: 'stripe-key' },
    ]);
  });

  it('T-CMP-06: INV-6 no secret value or credentialed URL appears anywhere in the IR', () => {
    const fakeValues = [
      'sk_fake_0123456789abcdef',
      'FakePgPassw0rd!xyz',
      'postgresql://app:FakePgPassw0rd!xyz@db:5432/app',
    ];
    for (const kind of TARGET_KINDS) {
      const spec2 = kind === 'aws' ? { ...spec, target: 'aws-sandbox', region: 'ap-south-1' } : spec;
      const text = JSON.stringify(
        expandIr(compileInput(spec2, kind, { availableSecretNames: ['stripe-key'] })),
      );
      for (const value of fakeValues) expect(text, `${kind} leaks ${value}`).not.toContain(value);
      expect(text, `${kind} has a credentialed URL`).not.toMatch(/:\/\/[^\s"/:@]+:[^\s"/@]+@/);
      expect(text).toContain('env:pg-db-password');
    }
  });
});

describe('expandStage: images, names and limits', () => {
  it('uses an image reference for components with image instead of build', () => {
    const c = { ...component('app'), build: null, image: 'registry.example/app:1' };
    const ir = expandIr(compileInput(specOf([c]), 'local_docker'));
    expect(instance(ir, 'app').inputs['image_id']).toEqual({ $imageRef: 'registry.example/app:1' });
  });

  it('keeps component resource names within 55 characters', () => {
    const env = { id: ENV.id, name: 'a'.repeat(32) };
    const ir = expandIr(
      compileInput(specOf([component('c'.repeat(20))]), 'local_docker', { environment: env }),
    );
    const name = instance(ir, 'c'.repeat(20)).inputs['name'] as string;
    expect(name).toHaveLength(55);
  });

  it('T-CMP-06: INV-4 reports compile.too_many_resources for a catalog copy that creates more than 40 resources', () => {
    const catalog = {
      ...MODULE_CATALOG,
      modules: MODULE_CATALOG.modules.map((m) =>
        m.id === 'ld-network'
          ? {
              ...m,
              creates: Array.from({ length: 41 }, (_, i) => ({
                ...(m.creates[0] as (typeof m.creates)[number]),
                name: `n${String(i)}`,
              })),
            }
          : m,
      ),
    };
    const input = compileInput(fixtureSpec('notes-local.yaml'), 'local_docker', { catalog });
    const resolved = resolveStage(input.spec);
    if (!resolved.ok) throw new Error('resolve failed');
    const shell = buildCandidateShell(PLANNING_PROFILES[0], input.spec, 'local_docker');
    if ('issues' in shell) throw new Error('shell failed');
    const result = expandStage(input, resolved.graph, shell);
    expect(result).toMatchObject({
      ok: false,
      issues: [
        {
          code: 'compile.too_many_resources',
          severity: 'error',
          path: '/spec/components',
          meta: { count: 44, limit: 40 },
        },
      ],
    });
  });

  it('T-CMP-05: reports compile.unsupported_component_type when the catalog lacks the module for a component', () => {
    const catalog = {
      ...MODULE_CATALOG,
      modules: MODULE_CATALOG.modules.filter((m) => m.id !== 'ld-postgres'),
    };
    const input = compileInput(fixtureSpec('notes-local.yaml'), 'local_docker', { catalog });
    const resolved = resolveStage(input.spec);
    const shell = buildCandidateShell(PLANNING_PROFILES[0], input.spec, 'local_docker');
    if (!resolved.ok || 'issues' in shell) throw new Error('setup failed');
    expect(expandStage(input, resolved.graph, shell)).toMatchObject({
      ok: false,
      issues: [
        {
          code: 'compile.unsupported_component_type',
          path: '/spec/components/1/type',
          meta: { component: 'db' },
        },
      ],
    });
  });

  it('T-CMP-06: expansion is deterministic and does not depend on the order of the input components', () => {
    const spec = fixtureSpec('notes-local.yaml');
    const shuffled: NormalizedSpec = { ...spec, components: [...spec.components].reverse() };
    for (const kind of TARGET_KINDS) {
      const s = kind === 'aws' ? { ...spec, target: 'aws-sandbox', region: 'ap-south-1' } : spec;
      const t = kind === 'aws' ? { ...shuffled, target: 'aws-sandbox', region: 'ap-south-1' } : shuffled;
      expect(JSON.stringify(expandIr(compileInput(t, kind)))).toBe(
        JSON.stringify(expandIr(compileInput(s, kind))),
      );
    }
  });
});

describe('expandStage: invariants INV-4 to INV-7', () => {
  const catalogCreates = (id: string) => MODULE_CATALOG.modules.find((m) => m.id === id)?.creates ?? [];

  /** INV-5: every resource that supports labels belongs to an instance whose labels or tags carry them. */
  function labelProblems(ir: EnvironmentIR): string[] {
    const problems: string[] = [];
    for (const r of ir.resources) {
      const created = catalogCreates(r.moduleId).find(
        (c) => `module.${r.moduleInstance}.${c.type}.${c.name}` === r.address,
      );
      if (!created?.supportsLabels) continue;
      const inst = instance(ir, r.moduleInstance);
      if (ir.target.kind === 'simulated') {
        // The simulator derives labels from ir.labels plus the instance component.
        for (const [k, v] of Object.entries(required()))
          if (ir.labels[k] !== v) problems.push(`${r.address}: ir.labels ${k}`);
        if (r.component !== null && inst.component !== r.component) problems.push(`${r.address}: component`);
        continue;
      }
      const labels = (inst.inputs['labels'] ?? inst.inputs['tags']) as Record<string, string> | undefined;
      for (const [k, v] of Object.entries(required(r.component ?? undefined))) {
        if (labels?.[k] !== v) problems.push(`${r.address}: label ${k}`);
      }
    }
    return problems;
  }

  it.each(TARGET_KINDS)('T-CMP-06: INV-4, INV-5, INV-7 hold for the demo-notes spec on %s', (kind) => {
    const spec = kind === 'aws' ? fixtureSpec('notes-aws.yaml') : fixtureSpec('notes-local.yaml');
    for (const profile of ['minimal-cost', 'balanced'] as const) {
      const ir = expandIr(compileInput(spec, kind), profile);
      expect(new Set(addresses(ir)).size).toBe(ir.resources.length);
      expect(ir.resources.length).toBeLessThanOrEqual(40);
      expect(labelProblems(ir)).toEqual([]);
    }
  });

  it('T-CMP-06: INV-7 a postgres component is never published, even if the spec object says public', () => {
    const publicDb: NormalizedComponent = { ...component('db', { type: 'postgres' }), expose: 'public' };
    const ld = expandIr(compileInput(specOf([publicDb, component('api', { port: 8080 })]), 'local_docker'));
    expect(instance(ld, 'db').inputs).not.toHaveProperty('publish');
    const aws = expandIr(
      compileInput(
        specOf([publicDb, component('api', { port: 8080 })], { target: 'aws-sandbox', region: 'ap-south-1' }),
        'aws',
      ),
    );
    expect(instance(aws, 'env').inputs['public_ports']).toEqual({});
    expect(aws.resources.find((r) => r.forEachKeys !== undefined)?.forEachKeys).toEqual([]);
  });

  // Random valid specs: components c0..c5, an optional postgres at c0, references only to earlier components.
  const outputsOf = (c: NormalizedComponent) =>
    c.type === 'postgres'
      ? ['host', 'port', 'database', 'user', 'password', 'connectionUrl']
      : ['internalUrl'];
  const specArb = fc
    .record({
      n: fc.integer({ min: 1, max: 6 }),
      hasDb: fc.boolean(),
      sizes: fc.array(fc.constantFrom('auto', 'xs', 's', 'm'), { minLength: 6, maxLength: 6 }),
      exposes: fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }),
      edges: fc.array(
        fc.record({
          from: fc.nat(5),
          to: fc.nat(5),
          pick: fc.nat(5),
          kind: fc.constantFrom('dependsOn', 'reference', 'secret', 'literal'),
        }),
        { maxLength: 14 },
      ),
    })
    .map(({ n, hasDb, sizes, exposes, edges }): NormalizedSpec => {
      const comps: NormalizedComponent[] = Array.from({ length: n }, (_, i) => ({
        ...component(`c${String(i)}`, {
          type: hasDb && i === 0 ? 'postgres' : 'container-service',
          port: hasDb && i === 0 ? 5432 : 8000 + i,
        }),
        size: sizes[i] as NormalizedComponent['size'],
        expose: hasDb && i === 0 ? 'internal' : exposes[i] ? 'public' : 'internal',
      }));
      for (const e of edges) {
        const from = e.from % n;
        const to = e.to % n;
        const target = comps[to] as NormalizedComponent;
        const source = comps[from] as NormalizedComponent;
        if (to >= from || source.type === 'postgres') continue; // only earlier targets keep the graph acyclic
        const index = source.env.length;
        if (e.kind === 'dependsOn')
          source.dependsOn = [...new Set([...source.dependsOn, target.name])].sort();
        else if (e.kind === 'reference') {
          const outs = outputsOf(target);
          source.env = [...source.env, ref(`V${String(index)}`, target.name, outs[e.pick % outs.length])];
        } else if (e.kind === 'secret')
          source.env = [...source.env, secret(`S${String(index)}`, 'fake-secret')];
        else
          source.env = [
            ...source.env,
            { name: `L${String(index)}`, source: { kind: 'value', value: 'literal' } },
          ];
      }
      return specOf(comps, { target: 'any' });
    });

  it.each(TARGET_KINDS)('T-CMP-06: properties over random valid specs on %s (seeded)', (kind) => {
    assertProperty(
      fc.property(specArb, fc.constantFrom(...PLANNING_PROFILES), (raw, profile) => {
        const spec = { ...raw, region: kind === 'aws' ? 'ap-south-1' : null };
        const resolved = resolveStage(spec);
        if (!resolved.ok) throw new Error(JSON.stringify(resolved.issues));
        const shell = buildCandidateShell(profile, spec, kind);
        if ('issues' in shell) {
          expect(kind).toBe('aws');
          expect(shell.issues[0]?.code).toBe('compile.fargate_size_unavailable');
          return;
        }
        const input = compileInput(spec, kind, { availableSecretNames: ['fake-secret'] });
        const expanded = expandStage(input, resolved.graph, shell);
        if (!expanded.ok) throw new Error(JSON.stringify(expanded.issues));
        const ir = expanded.ir;
        const text = JSON.stringify(ir);

        // INV-4: unique addresses, at most 40, sorted.
        const addr = addresses(ir);
        expect(new Set(addr).size).toBe(addr.length);
        expect(addr.length).toBeLessThanOrEqual(40);
        expect(addr).toEqual([...addr].sort());
        expect(ir.moduleInstances.map((i) => i.instance)).toEqual(
          [...ir.moduleInstances.map((i) => i.instance)].sort(),
        );
        // INV-5.
        expect(labelProblems(ir)).toEqual([]);
        // INV-6: only keys, never values or credentialed URLs; generated passwords are exactly the postgres components.
        expect(text).not.toMatch(/:\/\/[^\s"/:@]+:[^\s"/@]+@/);
        const generated = ir.secretsToMaterialize.filter((s) => s.kind === 'generated').map((s) => s.name);
        expect(generated).toEqual(
          spec.components.filter((c) => c.type === 'postgres').map((c) => `pg-${c.name}-password`),
        );
        expect(ir.secretsToMaterialize.map((s) => s.secretKey)).toEqual(
          ir.secretsToMaterialize.map((s) => s.secretKey).sort(),
        );
        // INV-7: postgres never public; aws ports unique.
        const postgresNames = spec.components.filter((c) => c.type === 'postgres').map((c) => c.name);
        if (kind === 'aws') {
          const envInputs = instance(ir, 'env').inputs;
          const publicPorts = envInputs['public_ports'] as Record<string, number>;
          for (const name of postgresNames) expect(publicPorts).not.toHaveProperty(name);
          const containers = instance(ir, 'task').inputs['containers'] as { port: number }[];
          expect(new Set(containers.map((c) => c.port)).size).toBe(containers.length);
        } else if (kind === 'local_docker') {
          for (const name of postgresNames) expect(instance(ir, name).inputs).not.toHaveProperty('publish');
        }
        // Routing: password and connection URL outputs never land in plain environment maps.
        const plainMaps: Record<string, string>[] =
          kind === 'local_docker'
            ? ir.moduleInstances.flatMap((i) =>
                i.inputs['environment'] ? [i.inputs['environment'] as Record<string, string>] : [],
              )
            : kind === 'aws'
              ? (instance(ir, 'task').inputs['containers'] as { environment: Record<string, string> }[]).map(
                  (c) => c.environment,
                )
              : [];
        for (const map of plainMaps)
          for (const value of Object.values(map)) expect(value).not.toMatch(/^(env|org):/);
        // Determinism.
        const again = expandStage(input, resolved.graph, shell);
        expect(JSON.stringify(again)).toBe(JSON.stringify(expanded));
      }),
    );
  });
});
