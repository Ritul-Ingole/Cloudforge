import { EnvironmentSpecV1Schema } from '@cloudforge/spec';
import { describe, expect, it } from 'vitest';
import { mockArchitectOutput, mockDiagnosisOutput } from '../src/index.js';
import type { ArchitectContext } from '../src/index.js';
import { ArchitectProposalSchema, DiagnosisReportSchema } from './schemas.js';

const LIMITS = {
  maxComponents: 6,
  ttlHours: { min: 1, max: 72 },
  sizes: ['auto', 'xs', 's', 'm'],
  componentTypes: ['container-service', 'postgres'],
  outputs: {},
};

function context(over: Partial<ArchitectContext> = {}): ArchitectContext {
  return {
    targets: [
      { name: 'local', kind: 'local_docker', regions: [] },
      { name: 'sim', kind: 'simulated', regions: [] },
    ],
    limits: LIMITS,
    analysis: null,
    baseSpecYaml: null,
    secretNames: [],
    ...over,
  };
}

type Spec = {
  spec: {
    target: string;
    ttl?: { hours: number };
    planningProfile: string;
    components: Record<string, unknown>[];
  };
};
const specOf = (out: ReturnType<typeof mockArchitectOutput>): Spec['spec'] => (out.spec as Spec).spec;
const names = (out: ReturnType<typeof mockArchitectOutput>): string[] =>
  specOf(out).components.map((c) => String(c['name']));

/** Every output must satisfy the strict schema and, when a spec is present, the real spec schema. */
function expectValid(out: ReturnType<typeof mockArchitectOutput>): void {
  expect(ArchitectProposalSchema.safeParse(out).success).toBe(true);
  if (out.spec !== null) expect(EnvironmentSpecV1Schema.safeParse(out.spec).success).toBe(true);
}

describe('mockArchitectOutput component rules (AI.md 4.6 rules 1 to 3)', () => {
  it.each(['web', 'a frontend', 'the UI'])('rule 1: %s gives the public web component', (prompt) => {
    const out = mockArchitectOutput(prompt, context());
    expect(specOf(out).components).toEqual([
      {
        name: 'web',
        type: 'container-service',
        build: { context: 'web' },
        port: 3000,
        expose: 'public',
        healthCheck: { path: '/' },
      },
    ]);
    expectValid(out);
  });

  it.each(['api', 'a backend', 'one service'])('rule 2: %s gives the internal api component', (prompt) => {
    const out = mockArchitectOutput(prompt, context());
    expect(specOf(out).components).toEqual([
      {
        name: 'api',
        type: 'container-service',
        build: { context: 'api' },
        port: 8080,
        expose: 'internal',
        healthCheck: { path: '/healthz' },
      },
    ]);
    expectValid(out);
  });

  it.each(['postgres', 'postgresql', 'a database', 'a db', 'some SQL'])(
    'rule 3: %s gives the db component',
    (prompt) => {
      const out = mockArchitectOutput(prompt, context());
      expect(specOf(out).components).toEqual([
        { name: 'db', type: 'postgres', postgres: { version: '17', database: 'app', user: 'app' } },
      ]);
      expectValid(out);
    },
  );

  it('matches whole words only', () => {
    const out = mockArchitectOutput('a webinar about apiary and subdb', context());
    expect(out.spec).toBeNull();
  });

  it('rules 5 and 6: api and db link by DATABASE_URL, web and api by API_URL, with dependsOn', () => {
    const out = mockArchitectOutput('web, api and database', context());
    expect(names(out)).toEqual(['api', 'db', 'web']);
    const [api, , web] = specOf(out).components;
    expect(api).toMatchObject({
      env: { DATABASE_URL: { fromComponent: { name: 'db', output: 'connectionUrl' } } },
      dependsOn: ['db'],
    });
    expect(web).toMatchObject({
      env: { API_URL: { fromComponent: { name: 'api', output: 'internalUrl' } } },
      dependsOn: ['api'],
    });
    expectValid(out);
  });

  it('does not link components that are not both present', () => {
    const out = mockArchitectOutput('web and database', context());
    expect(JSON.stringify(out.spec)).not.toContain('fromComponent');
  });
});

describe('mockArchitectOutput time to live, profile, unsupported words and target', () => {
  it.each([
    ['for 4 hours', 4],
    ['expire in 6h', 6],
    ['keep it 12 hrs', 12],
    ['0 hours please', 1],
    ['72 hour limit', 72],
  ])('rule 7: "%s" gives ttl %i', (text, hours) => {
    const out = mockArchitectOutput(`web ${text}`, context());
    expect(specOf(out).ttl).toEqual({ hours });
    expect(out.questions).toEqual([]);
  });

  it('rule 7: more than 72 hours is capped and asks a question', () => {
    const out = mockArchitectOutput('web for 100 hours', context());
    expect(specOf(out).ttl).toEqual({ hours: 72 });
    expect(out.questions).toEqual(['The maximum TTL is 72 hours. Is 72 hours acceptable?']);
    expectValid(out);
  });

  it('rule 7: uses the first match and no ttl when there is none', () => {
    expect(specOf(mockArchitectOutput('web for 2 hours or 9 hours', context())).ttl).toEqual({ hours: 2 });
    expect(specOf(mockArchitectOutput('web', context())).ttl).toBeUndefined();
  });

  it.each([
    ['cheap web', 'minimal-cost'],
    ['a minimal api', 'minimal-cost'],
    ['low cost database', 'minimal-cost'],
    ['fast web', 'balanced'],
    ['a stable api', 'balanced'],
    ['reliable db', 'balanced'],
    ['web', 'minimal-cost'],
    ['cheap but stable web', 'minimal-cost'],
  ])('rule 8: "%s" gives %s', (prompt, profile) => {
    expect(specOf(mockArchitectOutput(prompt, context())).planningProfile).toBe(profile);
  });

  it('rule 9: lists each unsupported word once, sorted, with the fixed reason', () => {
    const out = mockArchitectOutput('web with redis and Kafka and redis, plus s3 and a gpu', context());
    expect(out.unsupportedRequests).toEqual(
      ['gpu', 'kafka', 'redis', 's3'].map((request) => ({
        request,
        reason: 'CloudForge MVP supports only container-service and postgres components.',
      })),
    );
    expectValid(out);
  });

  it('rule 9: matches whole words only', () => {
    expect(mockArchitectOutput('web and s3cret redisplay', context()).unsupportedRequests).toEqual([]);
  });

  it('rule 10: a target named in the request wins', () => {
    expect(specOf(mockArchitectOutput('web on sim', context())).target).toBe('sim');
  });

  it('rule 10: otherwise the first local_docker target, then the first simulated one', () => {
    expect(specOf(mockArchitectOutput('web', context())).target).toBe('local');
    const onlySim = context({ targets: [{ name: 'sim', kind: 'simulated', regions: [] }] });
    expect(specOf(mockArchitectOutput('web', onlySim)).target).toBe('sim');
  });
});

describe('mockArchitectOutput analysis rules (rule 4) and the empty case (rule 11)', () => {
  const analysis: NonNullable<ArchitectContext['analysis']> = {
    layout: 'manifest',
    components: [
      {
        name: 'api',
        type: 'container-service',
        port: 9000,
        expose: 'internal',
        build: { context: 'services/api', dockerfile: 'Dockerfile.prod' },
        healthPath: '/ready',
        envNames: ['DATABASE_URL'],
        evidence: ['E2', 'E3'],
      },
      {
        name: 'db',
        type: 'postgres',
        postgres: { database: 'notes', user: 'notes' },
        envNames: [],
        evidence: ['E4'],
      },
      { name: 'worker', type: 'container-service', port: 7000, envNames: [], evidence: ['E5'] },
    ],
    edges: [],
    findingCodes: [],
  };

  it('copies port, build, health path and postgres names from a component with the same name', () => {
    const out = mockArchitectOutput('api with a database', context({ analysis }));
    const [api, db] = specOf(out).components;
    expect(api).toMatchObject({
      name: 'api',
      port: 9000,
      build: { context: 'services/api', dockerfile: 'Dockerfile.prod' },
      healthCheck: { path: '/ready' },
    });
    expect(db).toMatchObject({ name: 'db', postgres: { version: '17', database: 'notes', user: 'notes' } });
    expect(names(out)).toEqual(['api', 'db']);
    expectValid(out);
  });

  it('cites the analysis evidence for copied components and the user for the others', () => {
    const out = mockArchitectOutput('web, api and database', context({ analysis }));
    expect(out.assumptions).toEqual([
      { text: 'Component api is a container-service.', evidence: ['E2', 'E3'] },
      { text: 'Component db is a postgres.', evidence: ['E4'] },
      { text: 'Component web is a container-service.', evidence: ['user'] },
    ]);
    expect(out.confidence).toBe('high');
  });

  it('uses every analysis component as it is when no word of the request matches', () => {
    const out = mockArchitectOutput('please make it nice', context({ analysis }));
    expect(names(out)).toEqual(['api', 'db', 'worker']);
    expect(out.assumptions.map((a) => a.evidence)).toEqual([['E2', 'E3'], ['E4'], ['E5']]);
    expectValid(out);
  });

  it('confidence is medium without an analysis', () => {
    expect(mockArchitectOutput('web', context()).confidence).toBe('medium');
  });

  it('rule 11: no component gives a null spec, a question and low confidence', () => {
    const out = mockArchitectOutput('make it nice', context());
    expect(out).toEqual({
      summary: 'No components could be drafted from the request.',
      spec: null,
      assumptions: [],
      questions: [
        'Which components should the environment contain (for example a web frontend, an API and a PostgreSQL database)?',
      ],
      unsupportedRequests: [],
      confidence: 'low',
    });
    expectValid(out);
  });

  it('rule 11 keeps the unsupported words and puts the ttl question first', () => {
    const out = mockArchitectOutput('redis for 90 hours', context());
    expect(out.spec).toBeNull();
    expect(out.unsupportedRequests.map((u) => u.request)).toEqual(['redis']);
    expect(out.questions[0]).toBe('The maximum TTL is 72 hours. Is 72 hours acceptable?');
    expect(out.questions).toHaveLength(2);
  });
});

describe('mockArchitectOutput summary, metadata and determinism', () => {
  it('summary lists the component count and the sorted names; the spec is named ai-proposal', () => {
    const out = mockArchitectOutput('web, api, db', context());
    expect(out.summary).toBe('Draft with 3 components: api, db, web.');
    expect((out.spec as { metadata: unknown }).metadata).toEqual({ name: 'ai-proposal' });
  });

  it('gives the identical output for the identical input', () => {
    const run = () =>
      JSON.stringify(mockArchitectOutput('cheap web, api and postgres for 5 hours, no redis', context()));
    expect(run()).toBe(run());
  });

  it('does not depend on the order of words or on case', () => {
    const a = JSON.stringify(mockArchitectOutput('Database, API, Web', context()));
    const b = JSON.stringify(mockArchitectOutput('web api database', context()));
    expect(a).toBe(b);
  });

  it('never reads the context for the request words', () => {
    const withRedis = context({ secretNames: ['redis'], baseSpecYaml: 'redis' });
    expect(mockArchitectOutput('web', withRedis).unsupportedRequests).toEqual([]);
  });
});

describe('mockDiagnosisOutput', () => {
  const input = {
    operation: { type: 'apply', phase: 'verify_health', failureCode: 'HEALTH_CHECK_TIMEOUT' },
    logs: [
      { id: 'L1', level: 'info', text: 'starting' },
      { id: 'L118', level: 'warn', text: 'api: connection refused 127.0.0.1:49162' },
      { id: 'L119', level: 'error', text: 'later error' },
    ],
  };

  it('cites the first warn or error log line in one fact and one medium hypothesis', () => {
    const out = mockDiagnosisOutput(input);
    expect(out.knownFacts).toEqual([
      { text: 'Log L118: api: connection refused 127.0.0.1:49162', evidence: ['L118'] },
    ]);
    expect(out.hypotheses).toEqual([
      {
        title: 'Failure code HEALTH_CHECK_TIMEOUT',
        explanation: expect.any(String) as string,
        likelihood: 'medium',
        evidence: ['L118'],
        suggestedChecks: [],
      },
    ]);
    expect(out.suggestedActions).toEqual([expect.objectContaining({ kind: 'check_logs' })]);
    expect(DiagnosisReportSchema.safeParse(out).success).toBe(true);
  });

  it('falls back to F:operation.failureCode when no log line is a warning or an error', () => {
    const out = mockDiagnosisOutput({ ...input, logs: [{ id: 'L1', level: 'info', text: 'x' }] });
    expect(out.knownFacts[0]?.evidence).toEqual(['F:operation.failureCode']);
    expect(out.hypotheses[0]?.evidence).toEqual(['F:operation.failureCode']);
    expect(DiagnosisReportSchema.safeParse(out).success).toBe(true);
  });

  it('copes with empty or odd input and stays valid', () => {
    for (const odd of [null, undefined, 'text', 5, {}, { logs: 'no' }]) {
      const out = mockDiagnosisOutput(odd);
      expect(out.hypotheses[0]?.title).toBe('Failure code unknown');
      expect(DiagnosisReportSchema.safeParse(out).success).toBe(true);
    }
  });

  it('truncates a long log line to fit the schema, and is deterministic', () => {
    const long = { ...input, logs: [{ id: 'L7', level: 'error', text: 'x'.repeat(1000) }] };
    const out = mockDiagnosisOutput(long);
    expect(DiagnosisReportSchema.safeParse(out).success).toBe(true);
    expect(JSON.stringify(mockDiagnosisOutput(long))).toBe(JSON.stringify(out));
  });
});
