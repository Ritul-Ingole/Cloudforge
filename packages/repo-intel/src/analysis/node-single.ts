import type { AnalysisComponent, Confidence, Finding } from '@cloudforge/contracts';
import type { EvidenceBook } from './evidence.js';
import { makeFinding } from './findings.js';
import type { Detected, DetectorInput, Suggestion } from './types.js';

const POSTGRES_PACKAGES = ['pg', 'postgres', '@prisma/client', 'knex', 'sequelize', 'typeorm'] as const;
const DEFAULT_PORT = 3000;

/** Component names: lowercase, `[^a-z0-9-]` replaced by `-`, cut to 20 characters, edge hyphens removed. */
export function sanitizeComponentName(raw: string, fallback: string): string {
  const name = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .slice(0, 20)
    .replace(/^-+|-+$/g, '');
  return name === '' ? fallback : name;
}

/** Port from the first `EXPOSE` instruction of a Dockerfile, with its 1-based line number. */
function exposedPort(dockerfile: string): { port: number; line: number } | null {
  const lines = dockerfile.split('\n');
  for (const [i, line] of lines.entries()) {
    const m = /^\s*EXPOSE\s+(\d{1,5})(?:\/(?:tcp|udp))?(?:\s|$)/i.exec(line);
    const port = m?.[1] === undefined ? NaN : Number(m[1]);
    if (port >= 1 && port <= 65535) return { port, line: i + 1 };
  }
  return null;
}

/** Port from `PORT=<n>` or `--port <n>` in the `start` script. */
function scriptPort(start: string): number | null {
  const m = /(?:\bPORT=|--port[ =])(\d{1,5})\b/.exec(start);
  const port = m?.[1] === undefined ? NaN : Number(m[1]);
  return port >= 1 && port <= 65535 ? port : null;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Node single-service detector: one container service built from `./Dockerfile`, with the port
 * taken from `EXPOSE` (high), the start script (medium) or the default 3000 (low).
 *
 * @see docs/specs/REPO_INTELLIGENCE.md#53-node-single-service
 */
export function detectNodeSingle(input: DetectorInput, book: EvidenceBook): Detected {
  const file = 'package.json';
  const fail = (message: string): Detected => ({
    components: [],
    edges: [],
    findings: [makeFinding('node.package_json_invalid', 'error', message, { file })],
    suggestions: [],
    unsupported: true,
  });

  let pkg: unknown;
  try {
    pkg = JSON.parse(input.files.get(file) ?? '') as unknown;
  } catch {
    return fail('package.json is not valid JSON.');
  }
  if (!isRecord(pkg)) return fail('package.json must contain a JSON object.');

  const findings: Finding[] = [];
  const rawName = typeof pkg['name'] === 'string' ? pkg['name'] : '';
  const name = sanitizeComponentName(rawName, 'app');
  const evidence = [
    book.add({
      file,
      pointer: rawName === '' ? null : '/name',
      line: null,
      note: `Service "${name}" detected from ${file}`,
    }),
  ];

  let port = DEFAULT_PORT;
  let portConfidence: Confidence = 'low';
  const dockerfile = input.files.get('Dockerfile');
  const exposed = dockerfile === undefined ? null : exposedPort(dockerfile);
  const scripts = isRecord(pkg['scripts']) ? pkg['scripts'] : {};
  const start = typeof scripts['start'] === 'string' ? scripts['start'] : '';
  const fromScript = scriptPort(start);
  if (exposed) {
    port = exposed.port;
    portConfidence = 'high';
    evidence.push(
      book.add({ file: 'Dockerfile', pointer: null, line: exposed.line, note: `EXPOSE ${String(port)}` }),
    );
  } else if (fromScript !== null) {
    port = fromScript;
    portConfidence = 'medium';
    evidence.push(
      book.add({
        file,
        pointer: '/scripts/start',
        line: null,
        note: `Port ${String(port)} from the start script`,
      }),
    );
  } else {
    findings.push(
      makeFinding('node.port_defaulted', 'info', `No port found; assuming ${String(DEFAULT_PORT)}.`, {
        file: 'Dockerfile',
      }),
    );
  }

  const deps = isRecord(pkg['dependencies']) ? Object.keys(pkg['dependencies']) : [];
  const suggestions: Suggestion[] = POSTGRES_PACKAGES.some((p) => deps.includes(p))
    ? [
        {
          code: 'node.add_postgres',
          message:
            'This service depends on a PostgreSQL client library; consider adding a postgres component.',
          component: name,
        },
      ]
    : [];

  const component: AnalysisComponent = {
    name,
    type: 'container-service',
    build: { context: '.', dockerfile: 'Dockerfile' },
    image: null,
    port,
    expose: 'public',
    healthCheck: { path: '/' },
    env: [],
    postgres: null,
    confidence: 'high',
    fieldConfidence: {
      type: 'high',
      build: 'high',
      port: portConfidence,
      expose: 'high',
      healthCheck: 'low',
    },
    evidence,
  };
  return { components: [component], edges: [], findings, suggestions, unsupported: false };
}
