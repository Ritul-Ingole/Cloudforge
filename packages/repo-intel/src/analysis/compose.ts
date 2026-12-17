import { LineCounter, isAlias, isCollection, parseAllDocuments, visit } from 'yaml';
import type { DocumentOptions, ParseOptions, SchemaOptions } from 'yaml';
import type { AnalysisComponent, AnalysisEdge, Confidence, Finding } from '@cloudforge/contracts';
import { normalizeRelativePath } from '@cloudforge/spec';
import { compareUtf8 } from '../sources/tree-digest.js';
import { createYamlLocator, pointerOf } from './evidence.js';
import type { EvidenceBook } from './evidence.js';
import { makeFinding } from './findings.js';
import { sanitizeComponentName } from './node-single.js';
import { isSecretLike } from './secrets.js';
import type { Detected, DetectorInput } from './types.js';

const MAX_BYTES = 65_536;
const MAX_DEPTH = 20;
const MAX_SERVICES = 6;
const POSTGRES_IMAGE = /^postgres:17(?:-alpine)?$/;
const PG_IDENT = /^[a-z][a-z0-9_]{0,30}$/;
const IGNORED_KEYS = new Set([
  'volumes',
  'networks',
  'command',
  'entrypoint',
  'privileged',
  'cap_add',
  'deploy',
  'secrets',
  'configs',
  'profiles',
  'extends',
]);

// Same safety options as the spec parser: no merge keys, no custom tags, unique keys, strict mode.
// Anchors, aliases and tags are rejected by the AST walk; `maxAliasCount: 0` is a second line of defense.
const YAML_OPTIONS: ParseOptions & DocumentOptions & SchemaOptions = {
  schema: 'core',
  merge: false,
  uniqueKeys: true,
  customTags: [],
  prettyErrors: true,
  strict: true,
};

type Loaded = { ok: true; value: unknown } | { ok: false; findings: Finding[] };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function loadCompose(text: string, file: string): Loaded {
  const invalid = (message: string): Loaded => ({
    ok: false,
    findings: [makeFinding('compose.invalid', 'error', message, { file })],
  });
  if (new TextEncoder().encode(text).length > MAX_BYTES)
    return invalid('The compose file is larger than 64 KiB.');
  const lineCounter = new LineCounter();
  const docs = parseAllDocuments(text, { ...YAML_OPTIONS, lineCounter });
  const doc = docs[0];
  if (docs.length !== 1 || !doc) return invalid('Expected exactly one YAML document.');
  if (doc.errors.length > 0) {
    return invalid(`YAML syntax error (${doc.errors.map((e) => e.code).join(', ')}).`);
  }
  const seen = { unsupportedFeature: false, tooDeep: false };
  visit(doc, {
    Node(_key, node, path) {
      if (isAlias(node) || node.anchor !== undefined || node.tag !== undefined)
        seen.unsupportedFeature = true;
      if (isCollection(node) && path.filter(isCollection).length + 1 > MAX_DEPTH) {
        seen.tooDeep = true;
        return visit.BREAK;
      }
      return undefined;
    },
  });
  if (seen.unsupportedFeature) {
    return {
      ok: false,
      findings: [
        makeFinding(
          'compose.yaml_unsupported_feature',
          'error',
          'YAML anchors, aliases and tags are not supported.',
          { file },
        ),
      ],
    };
  }
  if (seen.tooDeep) return invalid(`Nesting is deeper than ${String(MAX_DEPTH)} levels.`);
  return { ok: true, value: doc.toJS({ maxAliasCount: 0 }) as unknown };
}

/** Parses `"C"`, `"H:C"`, `"IP:H:C"` (optionally `/proto`) or a number; returns the container port. */
export function parseComposePort(entry: unknown): number | null {
  if (typeof entry === 'number')
    return Number.isInteger(entry) && entry >= 1 && entry <= 65535 ? entry : null;
  if (isRecord(entry)) return parseComposePort(entry['target']);
  if (typeof entry !== 'string') return null;
  const parts = entry.split('/')[0]?.split(':') ?? [];
  const last = parts[parts.length - 1];
  if (last === undefined || !/^\d{1,5}$/.test(last) || parts.length > 3) return null;
  const port = Number(last);
  return port >= 1 && port <= 65535 ? port : null;
}

/** Extracts `{ name, value }` pairs from an `environment` map or `K=V` list. `value` is null when unset. */
export function readComposeEnv(
  environment: unknown,
): { name: string; value: string | null; path: (string | number)[] }[] {
  const out: { name: string; value: string | null; path: (string | number)[] }[] = [];
  const scalar = (v: unknown): string | null =>
    typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : null;
  if (Array.isArray(environment)) {
    environment.forEach((item: unknown, i) => {
      if (typeof item !== 'string' || item === '') return;
      const eq = item.indexOf('=');
      if (eq === 0) return;
      out.push(
        eq < 0
          ? { name: item, value: null, path: [i] }
          : { name: item.slice(0, eq), value: item.slice(eq + 1), path: [i] },
      );
    });
  } else if (isRecord(environment)) {
    for (const key of Object.keys(environment))
      out.push({ name: key, value: scalar(environment[key]), path: [key] });
  }
  return out;
}

/** Host name of a `scheme://[user[:pass]@]host[:port]...` URL, lowercased, or null. */
export function urlHost(value: string): string | null {
  const m = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/(?:[^/?#@]*@)?([^/?#:@]+)/.exec(value);
  return m?.[1]?.toLowerCase() ?? null;
}

/** Path of the first `http(s)://localhost|127.0.0.1[:port]<path>` found in a healthcheck test. */
export function healthPathFromTest(test: unknown): string | null {
  const text = Array.isArray(test)
    ? test.map((t) => String(t)).join(' ')
    : typeof test === 'string'
      ? test
      : '';
  const m = /https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(\/[^\s"'|;&)?#]*)?/.exec(text);
  if (!m) return null;
  return m[1] ?? '/';
}

type Service = { key: string; name: string; raw: Record<string, unknown>; pointer: string };

/**
 * Compose subset detector. Maps services to components per REPO_INTELLIGENCE section 5.2.
 *
 * @see docs/specs/REPO_INTELLIGENCE.md#52-compose-subset
 */
export function detectCompose(input: DetectorInput, file: string, book: EvidenceBook): Detected {
  const fail = (findings: Finding[]): Detected => ({
    components: [],
    edges: [],
    findings,
    suggestions: [],
    unsupported: true,
  });

  const text = input.files.get(file);
  if (text === undefined)
    return fail([makeFinding('compose.invalid', 'error', 'The compose file could not be read.', { file })]);
  const loaded = loadCompose(text, file);
  if (!loaded.ok) return fail(loaded.findings);
  const root = loaded.value;
  const servicesRaw = isRecord(root) ? root['services'] : undefined;
  if (!isRecord(servicesRaw)) {
    return fail([
      makeFinding('compose.invalid', 'error', 'The compose file has no "services" mapping.', { file }),
    ]);
  }

  const locate = createYamlLocator(text);
  const findings: Finding[] = [];
  const supported: (Service & { kind: 'container-service' | 'postgres' })[] = [];

  for (const key of Object.keys(servicesRaw).sort(compareUtf8)) {
    const raw = servicesRaw[key];
    const pointer = pointerOf(['services', key]);
    if (!isRecord(raw)) {
      findings.push(
        makeFinding('compose.service_unsupported', 'warning', `Service "${key}" is not a mapping; skipped.`, {
          file,
          pointer,
        }),
      );
      continue;
    }
    const image = typeof raw['image'] === 'string' ? raw['image'] : null;
    if (raw['build'] !== undefined && raw['build'] !== null) {
      supported.push({ key, name: '', raw, pointer, kind: 'container-service' });
    } else if (image !== null && POSTGRES_IMAGE.test(image)) {
      supported.push({ key, name: '', raw, pointer, kind: 'postgres' });
    } else if (image !== null) {
      findings.push(
        makeFinding(
          'compose.image_unsupported',
          'warning',
          `Service "${key}" uses an unsupported image; skipped.`,
          {
            file,
            pointer: pointerOf(['services', key, 'image']),
            meta: { service: key },
          },
        ),
      );
    } else {
      findings.push(
        makeFinding(
          'compose.service_unsupported',
          'warning',
          `Service "${key}" has neither build nor image; skipped.`,
          {
            file,
            pointer,
            meta: { service: key },
          },
        ),
      );
    }
  }

  if (supported.length > MAX_SERVICES) {
    return fail([
      makeFinding(
        'compose.too_many_services',
        'error',
        `Found ${String(supported.length)} supported services; the limit is ${String(MAX_SERVICES)}.`,
        {
          file,
          pointer: '/services',
          meta: { count: String(supported.length), limit: String(MAX_SERVICES) },
        },
      ),
    ]);
  }

  const byName = new Map<string, string[]>();
  for (const s of supported) {
    s.name = sanitizeComponentName(s.key, 'service');
    byName.set(s.name, [...(byName.get(s.name) ?? []), s.key]);
  }
  const collisions = [...byName.entries()]
    .filter(([, keys]) => keys.length > 1)
    .sort(([a], [b]) => compareUtf8(a, b));
  if (collisions.length > 0) {
    return fail(
      collisions.map(([name, keys]) =>
        makeFinding(
          'compose.name_collision',
          'error',
          `Services ${keys.join(', ')} all map to the component name "${name}".`,
          {
            file,
            pointer: '/services',
            meta: { name, services: keys },
          },
        ),
      ),
    );
  }

  // Lookup for env host inference: compose service key (lowercase) or sanitized name -> component name.
  const hostToName = new Map<string, string>();
  for (const s of supported) {
    hostToName.set(s.key.toLowerCase(), s.name);
    hostToName.set(s.name, s.name);
  }
  const keyToName = new Map(supported.map((s) => [s.key, s.name]));
  const kindOf = new Map(supported.map((s) => [s.name, s.kind]));
  const edgeMap = new Map<string, AnalysisEdge>();
  const addEdge = (
    from: string,
    to: string,
    kind: AnalysisEdge['kind'],
    provenance: AnalysisEdge['provenance'],
    confidence: Confidence,
    evidence: string,
  ) => {
    const k = `${from}\0${to}\0${kind}\0${provenance}`;
    const known = edgeMap.get(k);
    if (known) known.evidence.push(evidence);
    else edgeMap.set(k, { from, to, kind, provenance, confidence, evidence: [evidence] });
  };

  const components: AnalysisComponent[] = [];
  for (const s of supported) {
    const base = ['services', s.key] as const;
    const evidence = [
      book.add({
        file,
        pointer: s.pointer,
        line: locate(base),
        note: `Service "${s.key}" is declared in ${file}`,
      }),
    ];

    const ignoredKeys = Object.keys(s.raw)
      .filter((k) => IGNORED_KEYS.has(k) || k.startsWith('x-'))
      .sort(compareUtf8);
    for (const key of ignoredKeys) {
      findings.push(
        makeFinding('compose.key_ignored', 'warning', `Key "${key}" of service "${s.key}" is ignored.`, {
          file,
          pointer: pointerOf([...base, key]),
          meta: { key, service: s.key },
        }),
      );
    }

    const envEntries = readComposeEnv(s.raw['environment']);

    if (s.kind === 'postgres') {
      const envValue = (n: string) => envEntries.find((e) => e.name === n)?.value ?? null;
      const db = envValue('POSTGRES_DB');
      const user = envValue('POSTGRES_USER');
      if (envEntries.some((e) => e.name === 'POSTGRES_PASSWORD')) {
        findings.push(
          makeFinding(
            'compose.password_ignored',
            'info',
            `POSTGRES_PASSWORD of "${s.key}" is ignored; CloudForge generates the password.`,
            { file, pointer: pointerOf([...base, 'environment']) },
          ),
        );
      }
      components.push({
        name: s.name,
        type: 'postgres',
        build: null,
        image: null,
        port: 5432,
        expose: 'internal',
        healthCheck: null,
        env: [],
        postgres: {
          database: db !== null && PG_IDENT.test(db) ? db : 'app',
          user: user !== null && PG_IDENT.test(user) ? user : 'app',
        },
        confidence: 'high',
        fieldConfidence: { type: 'high', port: 'high', expose: 'high', postgres: 'high' },
        evidence,
      });
      continue;
    }

    // Container service.
    const fc: AnalysisComponent['fieldConfidence'] = { type: 'high' };
    const buildRaw = s.raw['build'];
    const contextRaw =
      typeof buildRaw === 'string' ? buildRaw : isRecord(buildRaw) ? (buildRaw['context'] ?? '.') : null;
    const dockerfileRaw = isRecord(buildRaw) ? (buildRaw['dockerfile'] ?? 'Dockerfile') : 'Dockerfile';
    const context =
      typeof contextRaw === 'string' ? normalizeRelativePath(contextRaw) : { ok: false as const };
    const dockerfile =
      typeof dockerfileRaw === 'string' ? normalizeRelativePath(dockerfileRaw) : { ok: false as const };
    if (!context.ok || !dockerfile.ok) {
      findings.push(
        makeFinding(
          'compose.path_invalid',
          'error',
          `The build path of service "${s.key}" is not a safe relative path.`,
          {
            file,
            pointer: pointerOf([...base, 'build']),
            meta: { service: s.key },
          },
        ),
      );
      continue;
    }
    fc.build = 'high';

    // Port and exposure.
    let port: number | null = null;
    let expose: 'public' | 'internal' = 'internal';
    let portPointer: (string | number)[] | null = null;
    const ports = s.raw['ports'];
    const exposes = s.raw['expose'];
    if (Array.isArray(ports) && ports.length > 0) {
      port = parseComposePort(ports[0]);
      expose = 'public';
      portPointer = [...base, 'ports', 0];
      if (ports.length > 1) {
        findings.push(
          makeFinding(
            'compose.extra_ports_ignored',
            'warning',
            `Only the first port of "${s.key}" is used.`,
            {
              file,
              pointer: pointerOf([...base, 'ports']),
              meta: { service: s.key },
            },
          ),
        );
      }
    } else if (Array.isArray(exposes) && exposes.length > 0) {
      port = parseComposePort(exposes[0]);
      portPointer = [...base, 'expose', 0];
    }
    if (port !== null && portPointer !== null) {
      fc.port = 'high';
      evidence.push(
        book.add({
          file,
          pointer: pointerOf(portPointer),
          line: locate(portPointer),
          note: `Service "${s.key}" listens on port ${String(port)}`,
        }),
      );
    } else {
      findings.push(
        makeFinding('compose.port_missing', 'warning', `No usable port found for service "${s.key}".`, {
          file,
          pointer: s.pointer,
          meta: { service: s.key },
        }),
      );
    }
    fc.expose = 'high';

    // Health check.
    const hc = isRecord(s.raw['healthcheck']) ? s.raw['healthcheck'] : null;
    const hcPath = hc ? healthPathFromTest(hc['test']) : null;
    if (hcPath !== null) {
      fc.healthCheck = 'medium';
      const p = [...base, 'healthcheck', 'test'];
      evidence.push(
        book.add({
          file,
          pointer: pointerOf(p),
          line: locate(p),
          note: `Health check path ${hcPath} of "${s.key}"`,
        }),
      );
    } else {
      fc.healthCheck = 'low';
    }

    // Environment.
    const env: AnalysisComponent['env'] = [];
    let envConfidence: Confidence = 'high';
    const seen = new Set<string>();
    for (const entry of envEntries) {
      if (seen.has(entry.name)) continue;
      seen.add(entry.name);
      const envPath = [...base, 'environment', ...entry.path];
      const envPointer = pointerOf(envPath);
      const value = entry.value;
      if (value === null) {
        env.push({ name: entry.name, kind: 'requires_input', value: null, reference: null });
        continue;
      }
      if (value.includes('${')) {
        env.push({ name: entry.name, kind: 'requires_input', value: null, reference: null });
        findings.push(
          makeFinding(
            'compose.interpolation_unsupported',
            'warning',
            `Environment variable ${entry.name} of "${s.key}" uses interpolation, which is not supported.`,
            { file, pointer: envPointer, meta: { name: entry.name } },
          ),
        );
        continue;
      }
      const host = urlHost(value);
      const target = host === null ? undefined : hostToName.get(host);
      if (target !== undefined && target !== s.name) {
        const output = kindOf.get(target) === 'postgres' ? 'connectionUrl' : 'internalUrl';
        env.push({
          name: entry.name,
          kind: 'reference',
          value: null,
          reference: { component: target, output },
        });
        envConfidence = 'medium';
        addEdge(
          s.name,
          target,
          'reference',
          'inferred.env_host',
          'medium',
          book.add({
            file,
            pointer: envPointer,
            line: locate(envPath),
            note: `${entry.name} of "${s.key}" points at host "${host ?? ''}"`,
          }),
        );
        continue;
      }
      if (isSecretLike(entry.name, value)) {
        env.push({ name: entry.name, kind: 'requires_input', value: null, reference: null });
        findings.push(
          makeFinding(
            'analysis.secret_like_value',
            'warning',
            `Environment variable ${entry.name} of "${s.key}" looks like a secret; the value was not stored.`,
            { file, pointer: envPointer, meta: { name: entry.name } },
          ),
        );
        continue;
      }
      env.push({ name: entry.name, kind: 'literal', value, reference: null });
    }
    env.sort((a, b) => compareUtf8(a.name, b.name));
    if (env.length > 0) fc.env = envConfidence;

    // depends_on (list or map).
    const dependsOn = s.raw['depends_on'];
    const targets: { key: string; path: (string | number)[] }[] = Array.isArray(dependsOn)
      ? dependsOn.flatMap((d: unknown, i) =>
          typeof d === 'string' ? [{ key: d, path: [...base, 'depends_on', i] }] : [],
        )
      : isRecord(dependsOn)
        ? Object.keys(dependsOn).map((k) => ({ key: k, path: [...base, 'depends_on', k] }))
        : [];
    for (const t of targets) {
      const target = keyToName.get(t.key);
      if (target === undefined) {
        findings.push(
          makeFinding(
            'compose.dependency_skipped',
            'warning',
            `Service "${s.key}" depends on "${t.key}", which is not a supported service.`,
            {
              file,
              pointer: pointerOf(t.path),
              meta: { service: s.key, target: t.key },
            },
          ),
        );
        continue;
      }
      addEdge(
        s.name,
        target,
        'dependsOn',
        'compose.depends_on',
        'high',
        book.add({
          file,
          pointer: pointerOf(t.path),
          line: locate(t.path),
          note: `"${s.key}" depends on "${t.key}"`,
        }),
      );
    }

    components.push({
      name: s.name,
      type: 'container-service',
      build: { context: context.path, dockerfile: dockerfile.path },
      image: null,
      port,
      expose,
      healthCheck: { path: hcPath ?? '/' },
      env,
      postgres: null,
      confidence: 'high',
      fieldConfidence: fc,
      evidence,
    });
  }

  return { components, edges: [...edgeMap.values()], findings, suggestions: [], unsupported: false };
}
