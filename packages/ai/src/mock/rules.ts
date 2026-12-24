import type { ComponentSpec, EnvironmentSpecV1 } from '@cloudforge/spec';
import type {
  ArchitectAnalysisComponent,
  ArchitectContext,
  ArchitectProposalRaw,
  DiagnosisReportRaw,
} from '../provider.js';

/**
 * The deterministic rule-based generators of the mock provider (AI.md section 4.6). They match patterns on the
 * lower-cased user request only, never on the context, and never read instructions inside it. There is no clock and
 * no randomness; every list in the output is sorted.
 */

type Container = Extract<ComponentSpec, { type: 'container-service' }>;
type Postgres = Extract<ComponentSpec, { type: 'postgres' }>;

const UNSUPPORTED_REASON = 'CloudForge MVP supports only container-service and postgres components.';
const TTL_QUESTION = 'The maximum TTL is 72 hours. Is 72 hours acceptable?';
const NO_COMPONENTS_QUESTION =
  'Which components should the environment contain (for example a web frontend, an API and a PostgreSQL database)?';
const MAX_TTL_HOURS = 72;
const MAX_ASSUMPTION_EVIDENCE = 5;

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const has = (text: string, pattern: RegExp): boolean => pattern.test(text);

function webComponent(): Container {
  return {
    name: 'web',
    type: 'container-service',
    build: { context: 'web' },
    port: 3000,
    expose: 'public',
    healthCheck: { path: '/' },
  };
}

function apiComponent(): Container {
  return {
    name: 'api',
    type: 'container-service',
    build: { context: 'api' },
    port: 8080,
    expose: 'internal',
    healthCheck: { path: '/healthz' },
  };
}

function dbComponent(): Postgres {
  return { name: 'db', type: 'postgres', postgres: { version: '17', database: 'app', user: 'app' } };
}

/** Rule 4: the analysis values replace the defaults of a component with the same name. */
function withAnalysis(base: ComponentSpec, from: ArchitectAnalysisComponent): ComponentSpec {
  if (base.type === 'postgres') {
    return from.postgres == null
      ? base
      : {
          ...base,
          postgres: { ...base.postgres, database: from.postgres.database, user: from.postgres.user },
        };
  }
  return {
    ...base,
    ...(from.port == null ? {} : { port: from.port }),
    ...(from.expose === undefined ? {} : { expose: from.expose }),
    ...(from.build == null ? {} : { build: { context: from.build.context, ...dockerfileOf(from.build) } }),
    ...(from.healthPath == null ? {} : { healthCheck: { path: from.healthPath } }),
  };
}

function dockerfileOf(build: { dockerfile?: string }): { dockerfile?: string } {
  return build.dockerfile === undefined ? {} : { dockerfile: build.dockerfile };
}

/** Rule 4, second half: an analysis component used as it is. */
function fromAnalysisOnly(from: ArchitectAnalysisComponent): ComponentSpec {
  if (from.type === 'postgres') {
    return {
      name: from.name,
      type: 'postgres',
      postgres: {
        version: '17',
        database: from.postgres?.database ?? 'app',
        user: from.postgres?.user ?? 'app',
      },
    };
  }
  return {
    name: from.name,
    type: 'container-service',
    build: { context: from.build?.context ?? from.name, ...dockerfileOf(from.build ?? {}) },
    port: from.port ?? 8080,
    expose: from.expose ?? 'internal',
    ...(from.healthPath == null ? {} : { healthCheck: { path: from.healthPath } }),
  };
}

function targetOf(request: string, context: ArchitectContext): string {
  for (const target of context.targets) {
    const escaped = target.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (has(request, new RegExp(`\\b${escaped}\\b`))) return target.name;
  }
  const local = context.targets.find((t) => t.kind === 'local_docker');
  if (local !== undefined) return local.name;
  const simulated = context.targets.find((t) => t.kind === 'simulated');
  if (simulated !== undefined) return simulated.name;
  // No target is known (no context). The pipeline's target allowlist rejects a name that is not in the real context.
  return 'local';
}

/**
 * The Architect rules, applied in the order of AI.md section 4.6. `prompt` is the text of the user request.
 */
export function mockArchitectOutput(prompt: string, context: ArchitectContext): ArchitectProposalRaw {
  const request = prompt.toLowerCase();
  const analysis = context.analysis;
  const questions: string[] = [];

  // Rules 1 to 3.
  const picked = new Map<string, ComponentSpec>();
  if (has(request, /\b(web|frontend|ui)\b/)) picked.set('web', webComponent());
  if (has(request, /\b(api|backend|service)\b/)) picked.set('api', apiComponent());
  if (has(request, /\b(postgres|postgresql|database|db|sql)\b/)) picked.set('db', dbComponent());

  // Rule 4.
  const copiedFromAnalysis = new Set<string>();
  const analysed = new Map((analysis?.components ?? []).map((c) => [c.name, c]));
  if (analysis !== null) {
    if (picked.size === 0) {
      for (const c of analysis.components) {
        picked.set(c.name, fromAnalysisOnly(c));
        copiedFromAnalysis.add(c.name);
      }
    } else {
      for (const [name, component] of [...picked]) {
        const from = analysed.get(name);
        if (from === undefined) continue;
        picked.set(name, withAnalysis(component, from));
        copiedFromAnalysis.add(name);
      }
    }
  }

  // Rules 5 and 6.
  const api = picked.get('api');
  const db = picked.get('db');
  const web = picked.get('web');
  if (api?.type === 'container-service' && db !== undefined) {
    picked.set('api', {
      ...api,
      env: { ...api.env, DATABASE_URL: { fromComponent: { name: 'db', output: 'connectionUrl' } } },
      dependsOn: [...new Set([...(api.dependsOn ?? []), 'db'])].sort(compare),
    });
  }
  const apiNow = picked.get('api');
  if (web?.type === 'container-service' && apiNow !== undefined) {
    picked.set('web', {
      ...web,
      env: { ...web.env, API_URL: { fromComponent: { name: 'api', output: 'internalUrl' } } },
      dependsOn: [...new Set([...(web.dependsOn ?? []), 'api'])].sort(compare),
    });
  }

  // Rule 7.
  let ttlHours: number | null = null;
  const ttl = /(\d+)\s*(?:h|hr|hrs|hour|hours)\b/.exec(request);
  if (ttl?.[1] !== undefined) {
    const n = Number(ttl[1]);
    if (n > MAX_TTL_HOURS) {
      ttlHours = MAX_TTL_HOURS;
      questions.push(TTL_QUESTION);
    } else {
      ttlHours = Math.max(n, 1);
    }
  }

  // Rule 8.
  const planningProfile: 'minimal-cost' | 'balanced' = has(request, /\b(cheap|minimal|low cost)\b/)
    ? 'minimal-cost'
    : has(request, /\b(fast|stable|reliable)\b/)
      ? 'balanced'
      : 'minimal-cost';

  // Rule 9.
  const unsupported = [
    ...new Set(request.match(/\b(?:redis|kafka|s3|lambda|kubernetes|gpu|mongodb)\b/g) ?? []),
  ]
    .sort(compare)
    .map((word) => ({ request: word, reason: UNSUPPORTED_REASON }));

  // Rule 11.
  const components = [...picked.values()].sort((a, b) => compare(a.name, b.name));
  if (components.length === 0) {
    questions.push(NO_COMPONENTS_QUESTION);
    return {
      summary: 'No components could be drafted from the request.',
      spec: null,
      assumptions: [],
      questions,
      unsupportedRequests: unsupported,
      confidence: 'low',
    };
  }

  // Rule 10.
  const spec: EnvironmentSpecV1 = {
    apiVersion: 'cloudforge.dev/v1',
    kind: 'EnvironmentSpec',
    metadata: { name: 'ai-proposal' },
    spec: {
      target: targetOf(request, context),
      ...(ttlHours === null ? {} : { ttl: { hours: ttlHours } }),
      planningProfile,
      components,
    },
  };

  const names = components.map((c) => c.name);
  return {
    summary: `Draft with ${String(components.length)} components: ${names.join(', ')}.`,
    spec,
    assumptions: components.map((c) => {
      const evidence = copiedFromAnalysis.has(c.name)
        ? (analysed.get(c.name)?.evidence ?? []).slice(0, MAX_ASSUMPTION_EVIDENCE)
        : [];
      return {
        text: `Component ${c.name} is a ${c.type}.`,
        evidence: evidence.length > 0 ? evidence : ['user'],
      };
    }),
    questions,
    unsupportedRequests: unsupported,
    confidence: analysis === null ? 'medium' : 'high',
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Diagnostics (AI.md sections 4.6 and 5)
// ---------------------------------------------------------------------------------------------------------------------

type DiagnosticsInput = {
  operation?: { failureCode?: unknown; phase?: unknown };
  logs?: { id?: unknown; level?: unknown; text?: unknown }[];
};

const MAX_FACT_CHARS = 300;

/**
 * The diagnosis rule: one known fact and one `medium` hypothesis, both citing the first log line of level `warn` or
 * `error`, or `F:operation.failureCode` when the input has none.
 */
export function mockDiagnosisOutput(input: unknown): DiagnosisReportRaw {
  const data = (typeof input === 'object' && input !== null ? input : {}) as DiagnosticsInput;
  const code =
    typeof data.operation?.failureCode === 'string' && data.operation.failureCode !== ''
      ? data.operation.failureCode
      : 'unknown';
  const phase = typeof data.operation?.phase === 'string' ? data.operation.phase : null;

  const line = (Array.isArray(data.logs) ? data.logs : []).find(
    (l) =>
      typeof l.id === 'string' &&
      /^L\d+$/.test(l.id) &&
      (l.level === 'warn' || l.level === 'error') &&
      typeof l.text === 'string',
  );
  const evidence = line === undefined ? 'F:operation.failureCode' : (line.id as string);
  const factText =
    line === undefined
      ? `The operation failed with code ${code}.`
      : `Log ${evidence}: ${(line.text as string).slice(0, MAX_FACT_CHARS - 20)}`;

  return {
    summary: `The operation failed with code ${code}${phase === null ? '' : ` in phase ${phase}`}.`,
    knownFacts: [{ text: factText, evidence: [evidence] }],
    hypotheses: [
      {
        title: `Failure code ${code}`,
        explanation: `The failure code ${code} is the most direct signal in the input. The cited evidence is the place to start.`,
        likelihood: 'medium',
        evidence: [evidence],
        suggestedChecks: [],
      },
    ],
    suggestedActions: [
      { kind: 'check_logs', description: 'Read the cited log lines and the operation log.' },
    ],
  };
}
