// Bundles the worker into dist/main.js (ESM, Node 24).
//
// Everything is bundled: the @cloudforge/* workspace packages (TypeScript source) and the npm
// packages they import (pino, uuid, pg, @prisma/*, @aws-sdk/client-sqs). pnpm does not link those
// into apps/worker/node_modules, so they would not resolve from dist/ if left external. The worker
// has no external runtime dependencies.
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));

await build({
  absWorkingDir: root,
  entryPoints: ['src/main.ts'],
  outfile: 'dist/main.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  sourcemap: true,
  // Bundled CommonJS packages (pg, pino) call require(); ESM output needs a real require.
  banner: {
    js: "import { createRequire as __cfCreateRequire } from 'node:module';\nconst require = __cfCreateRequire(import.meta.url);",
  },
  logLevel: 'info',
});
