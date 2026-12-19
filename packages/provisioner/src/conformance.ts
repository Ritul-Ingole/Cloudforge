import type { ConformanceReport, ExecutionChangeSummary, NormalizedChange } from '@cloudforge/contracts';
import type { EnvironmentIR, IRResource } from '@cloudforge/compiler';
import { compareCodePoints } from './sort.js';

const INDEX_SUFFIX = /\[(?:"(?:[^"\\]|\\.)*"|\d+)\]$/;

/**
 * The address without its trailing index: `a.b.c["web|203.0.113.4/32"]` and `a.b.c[0]` both become `a.b.c`.
 * A key may hold any character, including `/`, `|` and `]`, as long as it is quoted.
 */
export function stripIndex(address: string): string {
  return address.replace(INDEX_SUFFIX, '');
}

/** The Terraform address of one `for_each` instance. */
const indexed = (base: string, key: string): string => `${base}[${JSON.stringify(key)}]`;

/** The actions an IR resource allows (POLICY_AND_COST section 6.1). */
function allowedActions(resource: IRResource): NormalizedChange['actions'][] {
  if (resource.expectedAction === 'create') return ['create'];
  return resource.replaceAllowed ? ['no-op', 'update', 'replace'] : ['no-op', 'update'];
}

/**
 * Checks a plan summary against the IR. For every IR resource `create` allows only `create`, and
 * `update_or_noop` allows `no-op`, `update` and, only when `replaceAllowed`, a replacement. Any change on an
 * address the IR does not expect is `unexpected`, whatever its action (a `delete` too). `for_each` resources
 * are matched by their full indexed address, from `forEachKeys`. `action` is the plan action; the IR's own
 * `expectedAction` already follows it, so the check reads the IR.
 *
 * @see docs/specs/POLICY_AND_COST.md#61-action-compatibility
 */
export function checkConformance(
  summary: ExecutionChangeSummary,
  ir: EnvironmentIR,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- part of the interface; the IR's expectedAction already follows it
  _action: 'create' | 'update',
): ConformanceReport {
  const byBase = new Map<string, NormalizedChange[]>();
  for (const change of summary.changes) {
    const base = stripIndex(change.address);
    byBase.set(base, [...(byBase.get(base) ?? []), change]);
  }

  const unexpected: ConformanceReport['unexpected'] = [];
  const missing: string[] = [];
  const incompatible: ConformanceReport['incompatible'] = [];
  const known = new Set(ir.resources.map((r) => r.address));

  for (const resource of ir.resources) {
    const changes = byBase.get(resource.address) ?? [];
    const expectedAddresses =
      resource.forEachKeys === undefined
        ? [resource.address]
        : resource.forEachKeys.map((key) => indexed(resource.address, key));
    const seen = new Set(changes.map((c) => c.address));

    for (const address of expectedAddresses) if (!seen.has(address)) missing.push(address);
    const allowed = allowedActions(resource);
    for (const change of changes) {
      if (!expectedAddresses.includes(change.address)) {
        unexpected.push({ address: change.address, actions: change.actions });
      } else if (!allowed.includes(change.actions)) {
        incompatible.push({
          address: change.address,
          expected: allowed.join('|'),
          actual: change.actions,
        });
      }
    }
  }
  for (const change of summary.changes) {
    if (!known.has(stripIndex(change.address))) {
      unexpected.push({ address: change.address, actions: change.actions });
    }
  }

  const byAddress = (a: { address: string }, b: { address: string }): number =>
    compareCodePoints(a.address, b.address);
  unexpected.sort(byAddress);
  incompatible.sort(byAddress);
  missing.sort(compareCodePoints);
  return {
    conforming: unexpected.length === 0 && missing.length === 0 && incompatible.length === 0,
    unexpected,
    missing,
    incompatible,
  };
}
