import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { ApplicationManifestV1Schema, EnvironmentSpecV1Schema } from '../src/schema.js';

/** JSON Schemas generated from the Zod schemas, keyed by file name in `packages/spec/schema/`. */
export function buildSchemas(): Record<string, unknown> {
  return {
    'environment-spec.v1.schema.json': {
      title: 'CloudForge EnvironmentSpec v1',
      ...z.toJSONSchema(EnvironmentSpecV1Schema),
    },
    'application-manifest.v1.schema.json': {
      title: 'CloudForge ApplicationManifest v1',
      ...z.toJSONSchema(ApplicationManifestV1Schema),
    },
  };
}

const schemaDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../schema');

/**
 * Writes the schema files. A file is rewritten only when its content actually changed, so a
 * Prettier-formatted committed file is left alone (run `pnpm format` after a real change).
 */
function main(): void {
  for (const [file, schema] of Object.entries(buildSchemas())) {
    const target = path.join(schemaDir, file);
    const current = existsSync(target) ? (JSON.parse(readFileSync(target, 'utf8')) as unknown) : undefined;
    if (isDeepStrictEqual(current, schema)) {
      console.log(`unchanged ${file}`);
      continue;
    }
    writeFileSync(target, `${JSON.stringify(schema, null, 2)}\n`);
    console.log(`wrote ${file}`);
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
