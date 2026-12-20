import { z } from 'zod';
import type { NormalizedChange } from '@cloudforge/contracts';
import { stripIndex } from '../conformance.js';
import { AdapterError } from '../types.js';

/**
 * Parses `terraform show -json` output into normalized changes. Unknown top-level keys are ignored; an
 * unknown `mode` or action fails. Sensitive and unknown values are never copied.
 *
 * @see docs/specs/TERRAFORM_EXECUTION.md#6-plan-parsing-and-conformance
 */

const ACTIONS = ['no-op', 'create', 'read', 'update', 'delete'] as const;

const ResourceChangeSchema = z.object({
  address: z.string().min(1),
  module_address: z.string().optional(),
  mode: z.enum(['managed', 'data']),
  type: z.string().min(1),
  name: z.string().min(1),
  index: z.union([z.string(), z.number()]).optional(),
  change: z.object({
    actions: z.array(z.enum(ACTIONS)).min(1),
    before: z.unknown(),
    after: z.unknown(),
    after_unknown: z.unknown().optional(),
    before_sensitive: z.unknown().optional(),
    after_sensitive: z.unknown().optional(),
  }),
});

const PlanSchema = z.object({
  format_version: z.string().min(1),
  terraform_version: z.string().optional(),
  resource_changes: z.array(ResourceChangeSchema).optional(),
  configuration: z.object({ provider_config: z.record(z.string(), z.unknown()).optional() }).optional(),
});

type ResourceChange = z.infer<typeof ResourceChangeSchema>;

export type ParsedPlan = {
  formatVersion: string;
  terraformVersion: string | null;
  /** Empty: the plan JSON holds version constraints, not resolved versions. CF-063 records the locked versions. */
  providerVersions: Record<string, string>;
  changes: NormalizedChange[];
};

type KeyValue = string | number | boolean | null;

/** Allowlisted, non-sensitive attributes per resource type (TERRAFORM_EXECUTION section 6). */
const KEY_ATTRIBUTES: ReadonlyMap<string, readonly string[]> = new Map([
  ['docker_container', ['name', 'image', 'memory', 'cpu_shares']],
  ['docker_network', ['name']],
  ['aws_ecs_task_definition', ['family', 'cpu', 'memory']],
  ['aws_ecs_service', ['name', 'desired_count']],
  ['aws_security_group', ['name', 'vpc_id']],
  ['aws_vpc_security_group_ingress_rule', ['cidr_ipv4', 'from_port', 'to_port', 'ip_protocol']],
  ['aws_cloudwatch_log_group', ['name', 'retention_in_days']],
]);

export function parseTerraformPlanJson(json: unknown): ParsedPlan {
  const parsed = PlanSchema.safeParse(json);
  if (!parsed.success) {
    // The path names the field only. The message never carries plan values.
    const path = parsed.error.issues[0]?.path.map(String).join('.') ?? 'root';
    throw new AdapterError(
      'TF_PLAN_FAILED',
      `terraform plan JSON does not match the expected schema at ${path}`,
    );
  }
  const plan = parsed.data;
  return {
    formatVersion: plan.format_version,
    terraformVersion: plan.terraform_version ?? null,
    providerVersions: {},
    changes: (plan.resource_changes ?? []).map(toChange),
  };
}

function toChange(rc: ResourceChange): NormalizedChange {
  const actions = normalizeActions(rc.mode, rc.change.actions);
  const isDelete = actions === 'delete';
  const source = asRecord(isDelete ? rc.change.before : rc.change.after);
  const unknown = asRecord(isDelete ? undefined : rc.change.after_unknown);
  const sensitive = asRecord(isDelete ? rc.change.before_sensitive : rc.change.after_sensitive);
  const marked = (key: string): boolean => containsTrue(unknown?.[key]) || containsTrue(sensitive?.[key]);
  return {
    address: rc.address,
    baseAddress: stripIndex(rc.address),
    type: rc.type,
    actions,
    labels: readLabels(rc.type, source, marked),
    keyAttributes: readKeyAttributes(rc.type, source, marked),
  };
}

/**
 * Data sources are reported as `read`, which the policy rules reject. Managed resources map `create`,
 * `update`, `delete`, `no-op`, and `[delete, create]` (either order) to `replace`.
 */
function normalizeActions(mode: 'managed' | 'data', actions: readonly string[]): NormalizedChange['actions'] {
  if (mode === 'data') return 'read';
  const key = actions.join(',');
  switch (key) {
    case 'no-op':
      return 'no-op';
    case 'create':
      return 'create';
    case 'update':
      return 'update';
    case 'delete':
      return 'delete';
    case 'create,delete':
    case 'delete,create':
      return 'replace';
    default:
      throw new AdapterError('TF_PLAN_FAILED', `unsupported action for a managed resource: ${key}`);
  }
}

function readKeyAttributes(
  type: string,
  source: Record<string, unknown> | undefined,
  marked: (key: string) => boolean,
): Record<string, KeyValue> {
  const out: Record<string, KeyValue> = {};
  for (const key of KEY_ATTRIBUTES.get(type) ?? []) {
    if (marked(key)) continue;
    const value = source?.[key];
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    ) {
      out[key] = value;
    }
  }
  return out;
}

/** Docker labels come from the `labels` block; AWS resources use `tags_all`. */
function readLabels(
  type: string,
  source: Record<string, unknown> | undefined,
  marked: (key: string) => boolean,
): Record<string, string> {
  const key = type.startsWith('docker_') ? 'labels' : 'tags_all';
  if (marked(key)) return {};
  const raw = source?.[key];
  const entries: [string, string][] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const entry = asRecord(item);
      if (typeof entry?.label === 'string' && typeof entry.value === 'string')
        entries.push([entry.label, entry.value]);
    }
  } else {
    for (const [label, value] of Object.entries(asRecord(raw) ?? {})) {
      if (typeof value === 'string') entries.push([label, value]);
    }
  }
  return Object.fromEntries(entries);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** True when a `*_unknown` or `*_sensitive` flag marks the value, at any depth. */
function containsTrue(value: unknown): boolean {
  if (value === true) return true;
  if (value === null || typeof value !== 'object') return false;
  return Object.values(value).some(containsTrue);
}
