// Bundles the API into dist/main.js (ESM, Node 24).
//
// External: the npm packages listed in apps/api/package.json "dependencies" (express, helmet, cors,
// cookie, zod, esbuild). pnpm installs those under apps/api/node_modules, so dist/main.js can
// resolve them at runtime.
// Bundled: the @cloudforge/* workspace packages (TypeScript source) and everything they import
// (pino, uuid, pg, @prisma/*, the generated Prisma client). pnpm does not link those into
// apps/api/node_modules, so they would not resolve from dist/ if left external.
// Also bundled: pino-http. It checks the logger with pino's internal symbols, so it must share the one
// bundled copy of pino that @cloudforge/core uses; as an external it would load a second pino.
//
// CF_BUILD_COMMIT (optional) becomes __CF_BUILD_COMMIT__; without it /v1/meta reports "dev".
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const BUNDLED = new Set(['pino-http']);
const external = Object.keys(pkg.dependencies).filter(
  (name) => !name.startsWith('@cloudforge/') && !BUNDLED.has(name),
);
// eslint-disable-next-line no-restricted-properties -- CF-017: build-time CF_BUILD_COMMIT define required by the task (section 6 step 6)
const commit = process.env.CF_BUILD_COMMIT;

await build({
  absWorkingDir: root,
  entryPoints: ['src/main.ts'],
  outfile: 'dist/main.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  sourcemap: true,
  external,
  define: commit ? { __CF_BUILD_COMMIT__: JSON.stringify(commit) } : {},
  // Bundled CommonJS packages (pg, pino) call require(); ESM output needs a real require.
  banner: {
    js: "import { createRequire as __cfCreateRequire } from 'node:module';\nconst require = __cfCreateRequire(import.meta.url);",
  },
  logLevel: 'info',
});
