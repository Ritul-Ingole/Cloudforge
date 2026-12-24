import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { MockResponseTable } from '../provider.js';

const SUFFIX = '.mock-responses.json';

/**
 * Loads the canned mock responses: every `*.mock-responses.json` file in `dir`, merged in file-name order (a later
 * file wins on a repeated key). Each file is one JSON object, case key to raw tool input. A missing directory or no
 * file means "rules only" and returns an empty table. A file that is not a JSON object is a configuration error and
 * the message names the file.
 *
 * @see docs/specs/AI.md#3-providers
 */
export function loadMockResponses(dir: string): MockResponseTable {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return {};
  const table: MockResponseTable = {};
  for (const name of readdirSync(dir)
    .filter((f) => f.endsWith(SUFFIX))
    .sort()) {
    const file = path.join(dir, name);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error(`Mock responses file ${name} is not valid JSON: ${(err as Error).message}`, {
        cause: err,
      });
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Mock responses file ${name} must hold one JSON object (case key to output).`);
    }
    for (const [key, value] of Object.entries(parsed)) table[key] = value;
  }
  return table;
}
