import { describe, expect, it } from 'vitest';
import { AdapterError, parseTerraformPlanJson, summarizePlan, type ImageRef } from '../../src/index.js';

/** A hand-written plan covering create, indexed replace, delete, a data source, and AWS tags. */
function samplePlan(): Record<string, unknown> {
  return {
    format_version: '1.2',
    terraform_version: '1.16.7',
    planned_values: { root_module: {} },
    configuration: { provider_config: { docker: { name: 'docker', version_constraint: '~> 4.5' } } },
    resource_changes: [
      {
        address: 'docker_network.edge',
        mode: 'managed',
        type: 'docker_network',
        name: 'edge',
        change: {
          actions: ['create'],
          before: null,
          after: { name: 'cf-edge', labels: [{ label: 'cloudforge.env', value: 'env-1' }] },
          after_unknown: { id: true },
          before_sensitive: false,
          after_sensitive: {},
        },
      },
      {
        address: 'docker_container.web["web"]',
        index: 'web',
        mode: 'managed',
        type: 'docker_container',
        name: 'web',
        change: {
          actions: ['delete', 'create'],
          before: { name: 'cf-web-old', image: 'sha256:aaa', memory: 512, cpu_shares: 0, labels: [] },
          after: {
            name: 'cf-web',
            image: 'sha256:bbb',
            memory: 512,
            cpu_shares: 0,
            labels: [{ label: 'cloudforge.env', value: 'env-1' }],
            env: ['DB_PASSWORD=do-not-copy'],
          },
          after_unknown: { id: true },
          after_sensitive: { env: [false] },
        },
      },
      {
        address: 'docker_network.old',
        mode: 'managed',
        type: 'docker_network',
        name: 'old',
        change: {
          actions: ['delete'],
          before: { name: 'cf-old', labels: [{ label: 'cloudforge.env', value: 'env-1' }] },
          after: null,
          after_unknown: {},
        },
      },
      {
        address: 'data.docker_image.base',
        mode: 'data',
        type: 'docker_image',
        name: 'base',
        change: {
          actions: ['read'],
          before: null,
          after: { name: 'postgres:17' },
          after_unknown: { id: true },
        },
      },
      {
        address: 'aws_security_group.app',
        mode: 'managed',
        type: 'aws_security_group',
        name: 'app',
        change: {
          actions: ['update'],
          before: { name: 'old', vpc_id: 'vpc-1', tags_all: { Name: 'app' } },
          after: { name: 'app', vpc_id: 'vpc-1', tags_all: { 'cloudforge.env': 'env-1', Name: 'app' } },
          after_unknown: {},
          before_sensitive: {},
          after_sensitive: { name: true },
        },
      },
    ],
  };
}

const CONFIG_DIGEST = 'a'.repeat(64);
const IMAGES: ImageRef[] = [
  {
    component: 'api',
    kind: 'container',
    buildKey: 'k1',
    ref: 'cf/api:1',
    digest: `sha256:${'b'.repeat(64)}`,
  },
];

describe('Terraform plan JSON', () => {
  it('T-TF-02 parses each action and keeps only allowlisted, non-sensitive attributes', () => {
    const parsed = parseTerraformPlanJson(samplePlan());
    const byAddress = new Map(parsed.changes.map((c) => [c.address, c]));

    expect(byAddress.get('docker_network.edge')).toEqual({
      address: 'docker_network.edge',
      baseAddress: 'docker_network.edge',
      type: 'docker_network',
      actions: 'create',
      labels: { 'cloudforge.env': 'env-1' },
      keyAttributes: { name: 'cf-edge' },
    });
    expect(byAddress.get('docker_network.old')).toEqual({
      address: 'docker_network.old',
      baseAddress: 'docker_network.old',
      type: 'docker_network',
      actions: 'delete',
      labels: { 'cloudforge.env': 'env-1' },
      keyAttributes: { name: 'cf-old' },
    });
    // Indexed for_each: the full address keeps the index, the base address does not.
    expect(byAddress.get('docker_container.web["web"]')).toEqual({
      address: 'docker_container.web["web"]',
      baseAddress: 'docker_container.web',
      type: 'docker_container',
      actions: 'replace',
      labels: { 'cloudforge.env': 'env-1' },
      keyAttributes: { name: 'cf-web', image: 'sha256:bbb', memory: 512, cpu_shares: 0 },
    });
    // `env` is not on the allowlist, so the value is never copied.
    expect(JSON.stringify(byAddress.get('docker_container.web["web"]'))).not.toContain('do-not-copy');
    // A sensitive attribute is dropped, and the rest of the resource is kept.
    expect(byAddress.get('aws_security_group.app')).toEqual({
      address: 'aws_security_group.app',
      baseAddress: 'aws_security_group.app',
      type: 'aws_security_group',
      actions: 'update',
      labels: { 'cloudforge.env': 'env-1', Name: 'app' },
      keyAttributes: { vpc_id: 'vpc-1' },
    });
    expect(byAddress.get('data.docker_image.base')?.actions).toBe('read');
  });

  it('T-TF-02 builds the execution summary: sorted changes, managed counts only, and image digests', () => {
    const summary = summarizePlan(parseTerraformPlanJson(samplePlan()), CONFIG_DIGEST, IMAGES);
    expect(summary.terraformVersion).toBe('1.16.7');
    expect(summary.providerVersions).toEqual({});
    expect(summary.configDigest).toBe(CONFIG_DIGEST);
    expect(summary.counts).toEqual({ create: 1, update: 1, replace: 1, delete: 1, noop: 0 });
    expect(summary.changes.map((c) => c.address)).toEqual([
      'aws_security_group.app',
      'data.docker_image.base',
      'docker_container.web["web"]',
      'docker_network.edge',
      'docker_network.old',
    ]);
    expect(summary.imageDigests).toEqual({ api: `sha256:${'b'.repeat(64)}` });
  });

  it('T-TF-02 accepts an empty plan and a plan with no resource_changes key', () => {
    const parsed = parseTerraformPlanJson({ format_version: '1.2' });
    expect(parsed.changes).toEqual([]);
    expect(summarizePlan(parsed, CONFIG_DIGEST, []).counts).toEqual({
      create: 0,
      update: 0,
      replace: 0,
      delete: 0,
      noop: 0,
    });
  });

  it('T-TF-02 ignores unknown top-level keys', () => {
    expect(() =>
      parseTerraformPlanJson({ ...samplePlan(), timestamp: '2026-12-20T00:00:00Z', extra: 1 }),
    ).not.toThrow();
  });

  it('T-TF-02 fails on an unknown mode and does not put the value in the message', () => {
    const plan = samplePlan();
    const first = (plan.resource_changes as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    first.mode = 'SECRET_VALUE_123';
    let caught: unknown;
    try {
      parseTerraformPlanJson(plan);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AdapterError);
    expect((caught as AdapterError).code).toBe('TF_PLAN_FAILED');
    expect((caught as AdapterError).message).not.toContain('SECRET_VALUE_123');
  });

  it('T-TF-02 fails on an action combination that is not a replacement', () => {
    const plan = samplePlan();
    const first = (plan.resource_changes as Array<{ change: { actions: string[] } }>)[0] as {
      change: { actions: string[] };
    };
    first.change.actions = ['create', 'update'];
    expect(() => parseTerraformPlanJson(plan)).toThrow(AdapterError);
  });
});
