import type { Role, TargetKind } from '@cloudforge/contracts';
import { roleCan } from './org-context';

/**
 * What the plan screens read from `PlanDto.document`. The contract keeps the document loose (contracts may not
 * import the compiler, and neither may the web app), so every section is read by hand here. A missing or
 * malformed section becomes `null` or an empty list and the screen says "not available". Decimals stay strings.
 *
 * @see docs/specs/COMPILER.md#9-plan-document
 */

export type CostStatus = 'exact' | 'estimated' | 'provisional' | 'partial' | 'unknown';

export type CostLineItem = {
  resource: string;
  dimension: string;
  quantity: string;
  unit: string;
  rateUsd: string | null;
  hourlyUsd: string | null;
  verified: boolean;
};

export type PlanCost = {
  status: CostStatus;
  hourlyUsd: string | null;
  totalUsd: string | null;
  oneTimeUsd: string | null;
  lineItems: CostLineItem[];
  assumptions: string[];
  pricingVersion: string | null;
};

export type PolicyRow = {
  ruleId: string;
  severity: 'deny' | 'warn';
  outcome: 'pass' | 'deny' | 'warn';
  message: string;
  path: string | null;
};

export type GraphNodeData = {
  id: string;
  label: string;
  type: 'container-service' | 'postgres';
  expose: 'public' | 'internal';
  size: string;
  port: number | null;
};

export type GraphEdgeData = { from: string; to: string; kinds: string[]; vias: string[] };

export type PlanResource = {
  address: string;
  type: string;
  component: string | null;
  moduleInstance: string;
  expectedAction: string;
};

export type Candidate = {
  profile: string;
  feasible: boolean;
  infeasibleReasons: string[];
  cost: PlanCost | null;
  policy: PolicyRow[];
  scores: {
    costPerHourUsd: string | null;
    estimatedReadySeconds: number | null;
    isolation: number | null;
    parity: number | null;
  };
  resources: PlanResource[];
};

export type PlanInputs = {
  action: string | null;
  targetKind: string | null;
  region: string | null;
  ttlHours: number | null;
  requestedProfile: string | null;
  environmentName: string | null;
  commitSha: string | null;
};

export type PlanIssue = { path: string | null; code: string; message: string; severity: 'error' | 'warning' };

export type ParsedPlan = {
  status: 'feasible' | 'infeasible' | 'rejected' | null;
  inputs: PlanInputs | null;
  graph: { nodes: GraphNodeData[]; edges: GraphEdgeData[] } | null;
  selected: Candidate | null;
  alternatives: Candidate[];
  issues: PlanIssue[];
  explanations: { subject: string; code: string; text: string }[];
};

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const strings = (value: unknown): string[] => list(value).flatMap((v) => (typeof v === 'string' ? [v] : []));
const DECIMAL_TEXT = /^\d+(\.\d+)?$/;
/** A decimal that arrived as a string; anything else (a number, `undefined`) is "unknown", never zero. */
const decimal = (value: unknown): string | null =>
  typeof value === 'string' && DECIMAL_TEXT.test(value) ? value : null;

const COST_STATUS_VALUES: readonly string[] = ['exact', 'estimated', 'provisional', 'partial', 'unknown'];

export function parseCost(value: unknown): PlanCost | null {
  if (!isObj(value)) return null;
  const status = str(value.status);
  if (status === null || !COST_STATUS_VALUES.includes(status)) return null;
  return {
    status: status as CostStatus,
    hourlyUsd: decimal(value.hourlyUsd),
    totalUsd: decimal(value.totalUsd),
    oneTimeUsd: decimal(value.oneTimeUsd),
    lineItems: list(value.lineItems).flatMap((item): CostLineItem[] => {
      if (!isObj(item)) return [];
      return [
        {
          resource: str(item.resource) ?? '',
          dimension: str(item.dimension) ?? '',
          quantity: str(item.quantity) ?? '',
          unit: str(item.unit) ?? '',
          rateUsd: decimal(item.rateUsd),
          hourlyUsd: decimal(item.hourlyUsd),
          verified: item.verified === true,
        },
      ];
    }),
    assumptions: strings(value.assumptions),
    pricingVersion: str(value.pricingVersion),
  };
}

export function parsePolicy(value: unknown): PolicyRow[] {
  return list(value).flatMap((row): PolicyRow[] => {
    if (!isObj(row)) return [];
    const severity = row.severity === 'deny' ? 'deny' : 'warn';
    const outcome = row.outcome === 'deny' || row.outcome === 'warn' ? row.outcome : 'pass';
    return [
      {
        ruleId: str(row.ruleId) ?? '',
        severity,
        outcome,
        message: str(row.message) ?? '',
        path: str(row.path),
      },
    ];
  });
}

function parseCandidate(value: unknown): Candidate | null {
  if (!isObj(value)) return null;
  const scores = isObj(value.scores) ? value.scores : {};
  const ir = isObj(value.ir) ? value.ir : {};
  return {
    profile: str(value.profile) ?? '',
    feasible: value.feasible === true,
    infeasibleReasons: strings(value.infeasibleReasons),
    cost: parseCost(value.cost),
    policy: parsePolicy(value.policy),
    scores: {
      costPerHourUsd: decimal(scores.costPerHourUsd),
      estimatedReadySeconds: num(scores.estimatedReadySeconds),
      isolation: num(scores.isolation),
      parity: num(scores.parity),
    },
    resources: list(ir.resources).flatMap((r): PlanResource[] => {
      if (!isObj(r)) return [];
      const address = str(r.address);
      if (address === null) return [];
      return [
        {
          address,
          type: str(r.type) ?? '',
          component: str(r.component),
          moduleInstance: str(r.moduleInstance) ?? '',
          expectedAction: str(r.expectedAction) ?? '',
        },
      ];
    }),
  };
}

function parseGraph(value: unknown): ParsedPlan['graph'] {
  if (!isObj(value)) return null;
  const nodes = list(value.nodes).flatMap((n): GraphNodeData[] => {
    if (!isObj(n)) return [];
    const id = str(n.id);
    if (id === null) return [];
    return [
      {
        id,
        label: str(n.label) ?? id,
        type: n.type === 'postgres' ? 'postgres' : 'container-service',
        expose: n.expose === 'public' ? 'public' : 'internal',
        size: str(n.size) ?? '',
        port: num(n.port),
      },
    ];
  });
  const edges = list(value.edges).flatMap((e): GraphEdgeData[] => {
    if (!isObj(e)) return [];
    const from = str(e.from);
    const to = str(e.to);
    if (from === null || to === null) return [];
    return [{ from, to, kinds: strings(e.kinds), vias: strings(e.vias) }];
  });
  return { nodes, edges };
}

function parseInputs(value: unknown): PlanInputs | null {
  if (!isObj(value)) return null;
  return {
    action: str(value.action),
    targetKind: str(value.targetKind),
    region: str(value.region),
    ttlHours: num(value.ttlHours),
    requestedProfile: str(value.requestedProfile),
    environmentName: str(value.environmentName),
    commitSha: str(value.commitSha),
  };
}

export function parsePlanDocument(document: unknown): ParsedPlan {
  const doc = isObj(document) ? document : {};
  const status =
    doc.status === 'feasible' || doc.status === 'infeasible' || doc.status === 'rejected' ? doc.status : null;
  return {
    status,
    inputs: parseInputs(doc.inputs),
    graph: parseGraph(doc.graph),
    selected: parseCandidate(doc.selected),
    alternatives: list(doc.alternatives).flatMap((c) => {
      const parsed = parseCandidate(c);
      return parsed === null ? [] : [parsed];
    }),
    issues: list(doc.issues).flatMap((issue): PlanIssue[] => {
      if (!isObj(issue)) return [];
      return [
        {
          path: str(issue.path),
          code: str(issue.code) ?? '',
          message: str(issue.message) ?? '',
          severity: issue.severity === 'warning' ? 'warning' : 'error',
        },
      ];
    }),
    explanations: list(doc.explanations).flatMap((e) => {
      if (!isObj(e)) return [];
      const text = str(e.text);
      return text === null ? [] : [{ subject: str(e.subject) ?? '', code: str(e.code) ?? '', text }];
    }),
  };
}

/** The issues a user can act on: errors from the issues list, then denied policy rules (with their YAML path). */
export function blockingIssues(plan: ParsedPlan): { message: string; code: string; path: string | null }[] {
  const fromIssues = plan.issues
    .filter((i) => i.severity === 'error')
    .map((i) => ({ message: i.message, code: i.code, path: i.path }));
  const fromPolicy = (plan.selected?.policy ?? [])
    .filter((p) => p.outcome === 'deny')
    .map((p) => ({ message: p.message, code: p.ruleId, path: p.path }));
  return [...fromIssues, ...fromPolicy];
}

/**
 * Who is offered "Review and approve". The server decides; this only hides what can never work: a viewer never
 * approves, and only owners and admins approve AWS plans.
 */
export function canOfferApproval(role: Role, kind: TargetKind): boolean {
  if (kind === 'aws') return roleCan(role, 'plans.approve_aws');
  return role !== 'viewer';
}

// ---------------------------------------------------------------------------------------------
// Decimals: strings with up to 6 fraction digits, compared as integers (no floats).

const FRACTION_DIGITS = 6;
const CEILING = /^\d{1,6}(\.\d{1,6})?$/;

/** The value in millionths, or null when the text is not a plain decimal. */
export function decimalToMicros(value: string): bigint | null {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(value);
  if (match === null) return null;
  const whole = BigInt(match[1] ?? '0');
  const fraction = BigInt((match[2] ?? '').padEnd(FRACTION_DIGITS, '0') || '0');
  return whole * 1_000_000n + fraction;
}

/** -1, 0 or 1; null when either side is not a decimal. */
export function compareDecimals(a: string, b: string): -1 | 0 | 1 | null {
  const left = decimalToMicros(a);
  const right = decimalToMicros(b);
  if (left === null || right === null) return null;
  return left < right ? -1 : left > right ? 1 : 0;
}

/** "0" becomes "$0.00", "0.0416" becomes "$0.0416" (at least two digits, trailing zeros trimmed). */
export function formatUsd(value: string): string {
  const [whole = '0', fraction = ''] = value.split('.');
  const trimmed = fraction.replace(/0+$/, '').padEnd(2, '0');
  return `$${whole}.${trimmed}`;
}

/** The message for a ceiling that cannot be sent, or null. A known estimate is a floor. */
export function ceilingProblem(input: string, estimate: string | null): string | null {
  if (!CEILING.test(input)) return 'Enter an amount in USD per hour with up to 6 decimals, for example 0.05.';
  if (estimate !== null && compareDecimals(input, estimate) === -1) {
    return `The ceiling cannot be below the estimate of ${formatUsd(estimate)} per hour.`;
  }
  return null;
}
