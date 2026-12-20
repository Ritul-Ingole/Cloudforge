import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { canonicalJson } from '@cloudforge/core';
import { describe, expect, it } from 'vitest';
import {
  GenerateError,
  PROVIDER_CONSTRAINT,
  generateTerraformConfig,
  serializeConfig,
} from '../../src/index.js';
import type { ImageRef } from '../../src/index.js';
import { HOSTILE_ENV, IMAGES, hostileCandidate, input, notesLocalCandidate } from './helpers.js';

const digest = (c: string): string => `sha256:${c.repeat(64)}`;

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');
const GOLDEN = path.resolve(import.meta.dirname, '../golden');
const MODULES = path.join(REPO_ROOT, 'infra/modules/local-docker');
const LOCK = path.join(REPO_ROOT, 'infra/provider-locks/local-docker/.terraform.lock.hcl');

type Candidate = ReturnType<typeof notesLocalCandidate>;
type ModuleInstance = Candidate['ir']['moduleInstances'][number];

/** The module instance with this name. Throws when the fixture has no such instance. */
function instanceOf(candidate: Candidate, name: string): ModuleInstance {
  const found = candidate.ir.moduleInstances.find((instance) => instance.instance === name);
  if (found === undefined) throw new Error(`no instance ${name}`);
  return found;
}

const serialize = (candidate: Candidate, images: ImageRef[] = IMAGES) =>
  serializeConfig(generateTerraformConfig(input(candidate, { images })));

function mainOf(files: Record<string, string>): Record<string, Record<string, unknown>> {
  return JSON.parse(files['main.tf.json'] ?? '{}') as Record<string, Record<string, unknown>>;
}

function moduleBlock(files: Record<string, string>, name: string): Record<string, unknown> {
  const modules = mainOf(files).module as Record<string, Record<string, unknown>>;
  const block = modules[name];
  if (block === undefined) throw new Error(`no module ${name}`);
  return block;
}

/** A committed golden, read and written back in canonical form: sorted keys and one trailing newline. */
function canonicalFile(file: string): string {
  return `${canonicalJson(JSON.parse(readFileSync(file, 'utf8')) as unknown)}\n`;
}

function allFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    return statSync(full).isDirectory() ? allFiles(full) : [full];
  });
}

describe('local_docker configuration generation', () => {
  it('T-TF-03 publishes only on 127.0.0.1, and no module source uses 0.0.0.0', () => {
    const { files } = serialize(notesLocalCandidate());
    expect(files['main.tf.json']).not.toContain('0.0.0.0');
    expect(moduleBlock(files, 'web').publish).toBe(true);
    expect(moduleBlock(files, 'api').publish).toBe(false);
    for (const file of allFiles(MODULES)) {
      expect(readFileSync(file, 'utf8'), path.relative(REPO_ROOT, file)).not.toContain('0.0.0.0');
    }
    expect(readFileSync(path.join(MODULES, 'container-service/main.tf'), 'utf8')).toContain(
      'ip       = "127.0.0.1"',
    );
  });

  it('T-TF-03 escapes template text in values, so it is never evaluated', () => {
    const { files } = serialize(hostileCandidate());
    const env = moduleBlock(files, 'api').environment as Record<string, string>;
    expect(env.HOSTILE_FILE).toBe('$${file("/etc/passwd")}');
    expect(env.HOSTILE_DIRECTIVE).toBe('%%{if true}x%%{endif}');
    // The raw form never reaches the file.
    expect(files['main.tf.json']).not.toContain(HOSTILE_ENV.HOSTILE_FILE);
  });

  it('T-TF-03 refers to secrets by key only and never writes a secret value', () => {
    const { files } = serialize(notesLocalCandidate());
    const api = moduleBlock(files, 'api');
    const db = moduleBlock(files, 'db');
    expect((api.secret_environment as Record<string, string>).DATABASE_URL).toBe(
      '${var.cf_secrets["env:conn-api-DATABASE_URL"]}',
    );
    expect(db.password).toBe('${var.cf_secrets["env:pg-db-password"]}');
    // No value for the generated password is in the IR, so none can be written.
    expect(files['variables.tf.json']).toContain('"sensitive":true');
  });

  it('T-TF-03 rejects a secret key that could close the quoted reference early', () => {
    const candidate = notesLocalCandidate();
    instanceOf(candidate, 'db').inputs.password = { $secretKey: 'env:x"]}${file("/etc/passwd")}' };
    expect(() => generateTerraformConfig(input(candidate))).toThrow(GenerateError);
  });

  it('T-TF-03 rejects inputs outside the module validation rules before any file is written', () => {
    const bad: Array<[string, unknown]> = [
      ['name', 'Bad_Name'],
      ['alias', 'Api_Service'],
      ['port', 80],
      ['port', 8080.5],
      ['cpu_shares', 300],
      ['memory_mb', 333],
      ['health_path', '/x y'],
      ['health_path', 'healthz'],
      ['health_interval_s', 0],
      ['publish', 'yes'],
      ['environment', { 'bad-key': 'x' }],
      ['environment', { OK: 42 }],
      ['labels', { Upper: 'x' }],
      ['network_name', 'cf-plain-network'],
      ['image_id', { $buildRef: 'nope' }],
    ];
    for (const [field, value] of bad) {
      const candidate = notesLocalCandidate();
      instanceOf(candidate, 'api').inputs[field] = value;
      expect(() => generateTerraformConfig(input(candidate)), field).toThrow(GenerateError);
    }
  });

  it('T-TF-03 rejects a plan that holds a resource type local_docker may not create', () => {
    const candidate = notesLocalCandidate();
    const [first] = candidate.ir.resources;
    if (first === undefined) throw new Error('fixture has no resources');
    candidate.ir.resources.push({ ...first, type: 'aws_security_group' });
    expect(() => generateTerraformConfig(input(candidate))).toThrow(/resource type/);
  });

  it('T-TF-03 rejects an image digest that is not sha256 with 64 hex characters', () => {
    const images: ImageRef[] = IMAGES.map((image) =>
      image.component === 'api' ? { ...image, digest: 'sha256:xyz' } : image,
    );
    expect(() => generateTerraformConfig(input(notesLocalCandidate(), { images }))).toThrow(GenerateError);
  });

  it('T-TF-03 resolves each image marker to the digest of its component and kind', () => {
    const { files } = serialize(notesLocalCandidate());
    expect(moduleBlock(files, 'api').image_id).toBe(IMAGES[0]?.digest);
    expect(moduleBlock(files, 'web').image_id).toBe(IMAGES[1]?.digest);
    expect(moduleBlock(files, 'db').image_id).toBe(IMAGES[2]?.digest);
  });

  it('T-TF-03 resolves an $imageRef marker to the digest of the external image it names', () => {
    const candidate = notesLocalCandidate();
    instanceOf(candidate, 'api').inputs.image_id = { $imageRef: 'ghcr.io/example/notes-api' };
    const images: ImageRef[] = [
      ...IMAGES,
      {
        component: 'ghcr.io/example/notes-api',
        kind: 'container',
        buildKey: 'k-ext',
        ref: 'ghcr.io/example/notes-api',
        digest: digest('4'),
      },
    ];
    const { files } = serialize(candidate, images);
    expect(moduleBlock(files, 'api').image_id).toBe(digest('4'));
  });

  it('T-TF-03 fails with a clear error when an $imageRef marker has no resolved image', () => {
    const candidate = notesLocalCandidate();
    instanceOf(candidate, 'api').inputs.image_id = { $imageRef: 'ghcr.io/example/missing' };
    expect(() => generateTerraformConfig(input(candidate))).toThrow(
      new GenerateError(
        'no resolved container image for "ghcr.io/example/missing": the image reference has no entry in the resolved image list',
      ),
    );
  });

  it('T-TF-03 the notes-local golden holds the generator output in canonical form', () => {
    const { files } = serialize(notesLocalCandidate());
    expect(canonicalFile(path.join(GOLDEN, 'notes-local.main.tf.json'))).toBe(files['main.tf.json']);
    for (const name of ['providers', 'backend', 'variables'] as const) {
      expect(canonicalFile(path.join(GOLDEN, `notes-local.${name}.tf.json`))).toBe(files[`${name}.tf.json`]);
    }
  });

  it('T-TF-03 the hostile golden holds the generator output in canonical form', () => {
    const { files } = serialize(hostileCandidate());
    for (const name of ['main', 'providers', 'backend', 'variables'] as const) {
      expect(canonicalFile(path.join(GOLDEN, `hostile-local.${name}.tf.json`))).toBe(
        files[`${name}.tf.json`],
      );
    }
  });
});

describe('local_docker configuration determinism', () => {
  it('T-TF-04 regenerating the same plan gives the same configDigest', () => {
    const first = serialize(notesLocalCandidate());
    const second = serialize(notesLocalCandidate());
    expect(second.configDigest).toBe(first.configDigest);
    expect(second.files).toEqual(first.files);
  });

  it('T-TF-04 shuffled module and resource order gives identical files and digest', () => {
    const candidate = notesLocalCandidate();
    const shuffled = structuredClone(candidate);
    shuffled.ir.moduleInstances.reverse();
    shuffled.ir.resources.reverse();
    for (const instance of shuffled.ir.moduleInstances) instance.dependsOn?.reverse();
    const a = serialize(candidate);
    const b = serialize(shuffled);
    expect(b.files).toEqual(a.files);
    expect(b.configDigest).toBe(a.configDigest);
  });

  it('T-TF-04 the digest changes when an input changes', () => {
    const changed = notesLocalCandidate();
    instanceOf(changed, 'api').inputs.environment = { EXTRA: 'value' };
    expect(serialize(changed).configDigest).not.toBe(serialize(notesLocalCandidate()).configDigest);
  });

  it('T-TF-04 serializes each file as sorted-key canonical JSON with one trailing newline', () => {
    const { files } = serialize(notesLocalCandidate());
    for (const content of Object.values(files)) {
      expect(content.endsWith('}\n')).toBe(true);
      expect(content.indexOf('\n')).toBe(content.length - 1);
      const reparsed = JSON.parse(content) as unknown;
      const sortedKeys = (value: unknown): boolean => {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) return true;
        const keys = Object.keys(value);
        const ordered = [...keys].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
        return keys.every((key, i) => key === ordered[i]) && Object.values(value).every(sortedKeys);
      };
      expect(sortedKeys(reparsed)).toBe(true);
    }
  });

  it('T-TF-04 the generator pins the provider the committed lock file records', () => {
    const lock = readFileSync(LOCK, 'utf8');
    expect(lock).toContain('version     = "4.5.0"');
    expect(lock).toContain(`constraints = "${PROVIDER_CONSTRAINT}"`);
    // One h1 hash per platform in the lock file: linux_amd64, darwin_arm64, darwin_amd64, windows_amd64.
    expect(lock.match(/"h1:/g)?.length).toBe(4);
  });
});
