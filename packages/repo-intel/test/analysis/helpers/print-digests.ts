// Child process used by determinism.test.ts: prints the process locale and every fixture digest.
import { resultDigest } from '../../../src/index.js';
import { FIXTURE_NAMES, analyzeFixture } from './fixtures.js';

const digests: Record<string, string> = {};
for (const name of FIXTURE_NAMES) digests[name] = resultDigest(await analyzeFixture(name));
console.log(JSON.stringify({ locale: new Intl.DateTimeFormat().resolvedOptions().locale, digests }));
