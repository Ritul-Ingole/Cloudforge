import type { AnalysisComponent, AnalysisEdge, Finding } from '@cloudforge/contracts';
import { normalizeRelativePath, parseManifestYaml } from '@cloudforge/spec';
import type { ApplicationManifestV1 } from '@cloudforge/spec';
import { compareUtf8 } from '../sources/tree-digest.js';
import { createYamlLocator, pointerOf } from './evidence.js';
import type { EvidenceBook } from './evidence.js';
import { makeFinding } from './findings.js';
import { isSecretLike } from './secrets.js';
import type { Detected, DetectorInput } from './types.js';

type ManifestComponent = ApplicationManifestV1['components'][number];
type EnvEntry = AnalysisComponent['env'][number];

const unsupported = (findings: Finding[]): Detected => ({
  components: [],
  edges: [],
  findings,
  suggestions: [],
  unsupported: true,
});

/** Normalizes a path that the schema already accepted. */
function norm(p: string): string {
  const n = normalizeRelativePath(p);
  return n.ok ? n.path : p;
}

function joinPath(dir: string, rel: string): string {
  return dir === '.' ? rel : `${dir}/${rel}`;
}

function hasDirectory(existence: ReadonlySet<string>, dir: string): boolean {
  if (dir === '.') return true;
  const prefix = `${dir}/`;
  for (const p of existence) if (p.startsWith(prefix)) return true;
  return false;
}

/**
 * Manifest detector: components map 1:1 from `cloudforge.yaml`, every fact has confidence `high`.
 * Edges come from `dependsOn` and `fromComponent`. Referenced build contexts, Dockerfiles and seed
 * files must exist.
 *
 * @see docs/specs/REPO_INTELLIGENCE.md#51-manifest
 */
export function detectManifest(input: DetectorInput, file: string, book: EvidenceBook): Detected {
  const text = input.files.get(file);
  if (text === undefined) {
    return unsupported([
      makeFinding('manifest.invalid', 'error', 'The manifest could not be read.', { file }),
    ]);
  }
  const parsed = parseManifestYaml(text);
  if (!parsed.ok) {
    return unsupported(
      parsed.issues.map((issue) =>
        makeFinding('manifest.invalid', 'error', `${issue.message} (${issue.code})`, {
          file,
          ...(issue.path !== undefined && issue.path !== '' ? { pointer: issue.path } : {}),
        }),
      ),
    );
  }

  const locate = createYamlLocator(text);
  const findings: Finding[] = [];
  const names = new Set(parsed.manifest.components.map((c) => c.name));
  const edgeMap = new Map<string, AnalysisEdge>();

  const addEdge = (from: string, to: string, kind: AnalysisEdge['kind'], evidence: string, ptr: string) => {
    if (!names.has(to)) {
      findings.push(
        makeFinding(
          'manifest.reference_unresolved',
          'error',
          `Component "${from}" refers to unknown "${to}".`,
          {
            file,
            pointer: ptr,
          },
        ),
      );
      return;
    }
    const key = `${from}\0${to}\0${kind}`;
    const known = edgeMap.get(key);
    if (known) known.evidence.push(evidence);
    else
      edgeMap.set(key, { from, to, kind, provenance: 'manifest', confidence: 'high', evidence: [evidence] });
  };

  const components = parsed.manifest.components.map((c, index) =>
    buildComponent(c, index, file, input, book, locate, findings, addEdge),
  );

  return { components, edges: [...edgeMap.values()], findings, suggestions: [], unsupported: false };
}

function buildComponent(
  c: ManifestComponent,
  index: number,
  file: string,
  input: DetectorInput,
  book: EvidenceBook,
  locate: (path: readonly (string | number)[]) => number | null,
  findings: Finding[],
  addEdge: (from: string, to: string, kind: AnalysisEdge['kind'], evidence: string, ptr: string) => void,
): AnalysisComponent {
  const base = ['components', index] as const;
  const evidence = [
    book.add({
      file,
      pointer: pointerOf(base),
      line: locate(base),
      note: `Component "${c.name}" is declared in ${file}`,
    }),
  ];

  if (c.type === 'postgres') {
    const seed = c.postgres.seed?.sqlFile;
    if (seed !== undefined && !input.existence.has(norm(seed))) {
      findings.push(
        makeFinding('manifest.path_missing', 'error', `Seed file "${norm(seed)}" does not exist.`, {
          file,
          pointer: pointerOf([...base, 'postgres', 'seed', 'sqlFile']),
        }),
      );
    }
    return {
      name: c.name,
      type: 'postgres',
      build: null,
      image: null,
      port: 5432,
      expose: 'internal',
      healthCheck: null,
      env: [],
      postgres: { database: c.postgres.database ?? 'app', user: c.postgres.user ?? 'app' },
      confidence: 'high',
      fieldConfidence: { type: 'high', port: 'high', expose: 'high', postgres: 'high' },
      evidence,
    };
  }

  let build: AnalysisComponent['build'] = null;
  if (c.build) {
    const context = norm(c.build.context);
    const dockerfile = norm(c.build.dockerfile ?? 'Dockerfile');
    build = { context, dockerfile };
    if (!hasDirectory(input.existence, context)) {
      findings.push(
        makeFinding('manifest.path_missing', 'error', `Build context "${context}" does not exist.`, {
          file,
          pointer: pointerOf([...base, 'build', 'context']),
        }),
      );
    } else if (!input.existence.has(joinPath(context, dockerfile))) {
      findings.push(
        makeFinding(
          'manifest.path_missing',
          'error',
          `Dockerfile "${joinPath(context, dockerfile)}" does not exist.`,
          {
            file,
            pointer: pointerOf([
              ...base,
              'build',
              c.build.dockerfile === undefined ? 'context' : 'dockerfile',
            ]),
          },
        ),
      );
    }
  }

  const env: EnvEntry[] = [];
  const envNames = Object.keys(c.env ?? {}).sort(compareUtf8);
  for (const name of envNames) {
    const value = (c.env ?? {})[name];
    if (value === undefined) continue;
    const envPath = [...base, 'env', name] as const;
    const envPointer = pointerOf(envPath);
    if ('fromComponent' in value) {
      const ref = value.fromComponent;
      env.push({
        name,
        kind: 'reference',
        value: null,
        reference: { component: ref.name, output: ref.output },
      });
      addEdge(
        c.name,
        ref.name,
        'reference',
        book.add({
          file,
          pointer: envPointer,
          line: locate(envPath),
          note: `Environment variable ${name} of "${c.name}" refers to "${ref.name}"`,
        }),
        envPointer,
      );
    } else if ('secretRef' in value) {
      env.push({ name, kind: 'requires_input', value: null, reference: null });
    } else if (isSecretLike(name, value.value)) {
      env.push({ name, kind: 'requires_input', value: null, reference: null });
      findings.push(
        makeFinding(
          'analysis.secret_like_value',
          'warning',
          `Environment variable ${name} of "${c.name}" looks like a secret; the value was not stored.`,
          { file, pointer: envPointer, meta: { name } },
        ),
      );
    } else {
      env.push({ name, kind: 'literal', value: value.value, reference: null });
    }
  }

  (c.dependsOn ?? []).forEach((target, j) => {
    const depPath = [...base, 'dependsOn', j] as const;
    addEdge(
      c.name,
      target,
      'dependsOn',
      book.add({
        file,
        pointer: pointerOf(depPath),
        line: locate(depPath),
        note: `"${c.name}" depends on "${target}"`,
      }),
      pointerOf(depPath),
    );
  });

  const fieldConfidence: AnalysisComponent['fieldConfidence'] = {
    type: 'high',
    port: 'high',
    expose: 'high',
    ...(build ? { build: 'high' as const } : {}),
    ...(c.image !== undefined ? { image: 'high' as const } : {}),
    ...(c.healthCheck ? { healthCheck: 'high' as const } : {}),
    ...(env.length > 0 ? { env: 'high' as const } : {}),
  };

  return {
    name: c.name,
    type: 'container-service',
    build,
    image: c.image ?? null,
    port: c.port,
    expose: c.expose ?? 'internal',
    healthCheck: c.healthCheck ? { path: c.healthCheck.path } : null,
    env,
    postgres: null,
    confidence: 'high',
    fieldConfidence,
    evidence,
  };
}
