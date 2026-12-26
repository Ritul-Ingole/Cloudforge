import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

// Static checks for the container images and the full compose profile (CF-079). No Docker needed.

const root = path.resolve(import.meta.dirname, '..');
const read = (file: string): string => readFileSync(path.join(root, file), 'utf8');

const NODE_BASE_LINE = /^FROM node:24\.23\.0-bookworm-slim@sha256:[0-9a-f]{64} AS \w+$/;
const TERRAFORM_SHA256 = '5454efcf7fc87f0c2113111b9a5c7182f0ca1c6f0f23a1e110a50770a8fe473b';
const DOCKERFILES = ['apps/api/Dockerfile', 'apps/worker/Dockerfile', 'apps/web/Dockerfile'];
const SECRET_NAMES = ['SECRETS_ENCRYPTION_KEY', 'SESSION_SECRET', 'API_KEY_PEPPER'];

interface ImagesModule {
  renderEnvFull(example: string): string;
  IMAGES: { name: string; dockerfile: string }[];
  WEB_API_URL: string;
}
// Dynamic import with a computed path: the module has no type declarations, so the shape is declared here.
const images = (await import(pathToFileURL(path.join(root, 'scripts/images.mjs')).href)) as ImagesModule;

/** Text of one build stage: from its `FROM ... AS <name>` line up to the next FROM line. */
function stage(file: string, name: string): string {
  const text = read(file);
  const froms = [...text.matchAll(/^FROM .*$/gm)];
  const index = froms.findIndex((match) => match[0].endsWith(` AS ${name}`));
  expect(index, `${file} has a stage named ${name}`).toBeGreaterThanOrEqual(0);
  const start = froms[index]?.index ?? 0;
  const end = froms[index + 1]?.index ?? text.length;
  return text.slice(start, end);
}

/** Lines of a stage that start with an instruction keyword (COPY, RUN, ...). */
const copyLines = (text: string): string[] => text.split('\n').filter((line) => /^\s*COPY\b/.test(line));

describe('Dockerfiles (AC-1, AC-2, AC-4)', () => {
  it('pins every base image by digest and never uses a floating tag', () => {
    for (const file of DOCKERFILES) {
      const froms = read(file)
        .split('\n')
        .filter((line) => line.startsWith('FROM '));
      expect(froms.length, `${file} has FROM lines`).toBeGreaterThan(0);
      for (const line of froms) {
        if (line.startsWith('FROM node:')) expect(line, file).toMatch(NODE_BASE_LINE);
        else expect(line, `${file} refers to an earlier stage`).toMatch(/^FROM (base|terraform) AS \w+$/);
      }
      expect(read(file), `${file} has no latest tag`).not.toContain(':latest');
    }
  });

  it('runs every runtime stage as the node user, never as root', () => {
    for (const file of DOCKERFILES) {
      const runtime = stage(file, 'runtime');
      expect(runtime, `${file} runtime stage sets USER node`).toMatch(/^USER node$/m);
      expect(runtime, `${file} runtime stage does not run as root`).not.toMatch(/^USER root$/m);
    }
  });

  it('never adds remote URLs and never copies an environment file', () => {
    for (const file of DOCKERFILES) {
      const text = read(file);
      expect(text, `${file} has no ADD of a URL`).not.toMatch(/^\s*ADD\s+https?:/m);
      expect(text, `${file} copies no .env file`).not.toMatch(/^\s*(COPY|ADD)\b.*\.env/m);
      for (const secret of SECRET_NAMES) expect(text, `${file} has no ${secret}`).not.toContain(secret);
    }
  });

  it('copies from the build stage only specific paths, never the whole repository', () => {
    for (const file of DOCKERFILES) {
      for (const line of copyLines(stage(file, 'runtime'))) {
        if (!line.includes('--from=build')) continue;
        expect(line, `${file}: ${line}`).not.toMatch(/--from=build\s+\/repo\/?\s/);
      }
    }
  });

  it('keeps the Prisma CLI out of every runtime image (only the migrate stage has it)', () => {
    for (const file of DOCKERFILES) {
      expect(stage(file, 'runtime').toLowerCase(), `${file} runtime`).not.toContain('prisma');
    }
    const migrate = stage('apps/api/Dockerfile', 'migrate');
    expect(stage('apps/api/Dockerfile', 'build')).toContain('--filter @cloudforge/db deploy --dev --legacy');
    expect(migrate).toContain('node_modules/prisma/build/index.js');
  });

  it('generates the Prisma client before bundling in the API and worker builds', () => {
    for (const [file, bundle] of [
      ['apps/api/Dockerfile', 'pnpm --filter @cloudforge/api build'],
      ['apps/worker/Dockerfile', 'pnpm --filter @cloudforge/worker build'],
    ] as const) {
      const build = stage(file, 'build');
      const generate = build.indexOf('pnpm db:generate');
      expect(generate, `${file} runs db:generate`).toBeGreaterThan(-1);
      expect(build.indexOf(bundle), `${file} bundles after generating`).toBeGreaterThan(generate);
    }
  });

  it('builds the API production tree with --legacy and drops the workspace packages from the deploy input', () => {
    const build = stage('apps/api/Dockerfile', 'build');
    expect(build).toContain('deploy --prod --legacy /out');
    expect(build).toContain('name.startsWith("@cloudforge/")');
  });

  it('verifies the Terraform archive against the pinned SHA256 and HashiCorp SUMS (AC-2)', () => {
    const terraform = stage('apps/worker/Dockerfile', 'terraform');
    expect(terraform).toContain(`TERRAFORM_SHA256_LINUX_AMD64=${TERRAFORM_SHA256}`);
    expect(terraform).toContain('terraform_${TERRAFORM_VERSION}_SHA256SUMS');
    expect(terraform).toContain('sha256sum -c official.sha256');
    expect(terraform).toContain('sha256sum -c -');
    expect(terraform).toContain("--proto '=https' --tlsv1.2");
    expect(terraform).not.toMatch(/--insecure|curl[^\n]* -k\b/);
  });

  it('copies only the worker bundle, package.json and the two infra folders into the runtime image', () => {
    const copies = copyLines(stage('apps/worker/Dockerfile', 'runtime'));
    expect(copies).toEqual([
      'COPY --from=terraform /usr/local/bin/terraform /usr/local/bin/terraform',
      'COPY --from=build /repo/apps/worker/package.json ./package.json',
      'COPY --from=build /repo/apps/worker/dist/main.js ./dist/main.js',
      'COPY --from=build /repo/infra/modules/local-docker ./infra/modules/local-docker',
      'COPY --from=build /repo/infra/provider-locks/local-docker ./infra/provider-locks/local-docker',
    ]);
  });

  it('gives the web image the API URL at build time and the standalone server its host and port', () => {
    const web = read('apps/web/Dockerfile');
    expect(web).toContain('ARG NEXT_PUBLIC_API_URL=http://localhost:4000');
    expect(web).toContain('cp -r apps/web/.next/static');
    const runtime = stage('apps/web/Dockerfile', 'runtime');
    expect(runtime).toContain('HOSTNAME=0.0.0.0');
    expect(runtime).toContain('CMD ["node", "server.js"]');
  });
});

describe('.dockerignore (AC-4)', () => {
  it('excludes environment files, local state, Terraform state, dependencies and build output', () => {
    const lines = read('.dockerignore')
      .split('\n')
      .map((line) => line.trim());
    for (const pattern of [
      '**/.env*',
      '.cloudforge',
      '**/*.tfstate*',
      '**/node_modules',
      '**/.next',
      '**/dist',
      'packages/db/src/generated',
    ]) {
      expect(lines, `.dockerignore excludes ${pattern}`).toContain(pattern);
    }
  });
});

describe('infra/local/compose.full.yaml (AC-3, AC-4)', () => {
  const compose = read('infra/local/compose.full.yaml');
  const service = (name: string): string => {
    const match = new RegExp(`^  ${name}:\\n((?:(?:    .*)?\\n)*)`, 'm').exec(compose);
    expect(match, `service ${name} exists`).not.toBeNull();
    return match?.[1] ?? '';
  };

  it('mounts no Docker socket anywhere', () => {
    expect(compose).not.toContain('docker.sock');
  });

  it('binds every published port to 127.0.0.1', () => {
    const ports = [...compose.matchAll(/^\s+- '([^']*)'$/gm)].map((match) => match[1]);
    expect(ports).toEqual(['127.0.0.1:4000:4000', '127.0.0.1:3000:3000']);
  });

  it('runs all four services for linux/amd64 under the full profile', () => {
    expect(compose.match(/^\s+platform: linux\/amd64$/gm)).toHaveLength(4);
    expect(compose.match(/^\s+profiles: \[full\]$/gm)).toHaveLength(4);
    expect(compose).not.toContain(':latest');
  });

  it('gives the API and the worker the env file, and waits for the migration job', () => {
    for (const name of ['api', 'worker']) {
      expect(service(name), `${name} env_file`).toContain('env_file: ../../.env.full');
      expect(service(name), `${name} waits for migrations`).toContain(
        'cloudforge-migrate:\n        condition: service_completed_successfully',
      );
    }
    expect(service('cloudforge-migrate')).toContain('target: migrate');
  });

  it('gives the web service no environment file and no environment variables', () => {
    const web = service('web');
    expect(web).not.toContain('env_file');
    expect(web).not.toContain('environment:');
    expect(web).toContain('NEXT_PUBLIC_API_URL: http://localhost:4000');
  });

  it('mounts fixtures and evals read-only, never the Docker socket', () => {
    expect(service('api')).toContain('../../fixtures/repos:/app/fixtures/repos:ro');
    expect(service('api')).toContain('../../evals:/app/evals:ro');
    expect(service('worker')).toContain('../../fixtures/repos:/app/fixtures/repos:ro');
    expect(service('worker')).not.toContain('../../evals');
  });
});

describe('scripts/images.mjs (AC-1, AC-4)', () => {
  it('builds the three images from their Dockerfiles, with the web API URL and the commit as build arguments', () => {
    expect(images.IMAGES.map((image) => image.name)).toEqual([
      'cloudforge-api',
      'cloudforge-worker',
      'cloudforge-web',
    ]);
    for (const image of images.IMAGES) {
      expect(DOCKERFILES, image.name).toContain(image.dockerfile);
    }
    expect(images.WEB_API_URL).toBe('http://localhost:4000');
  });

  it('renders .env.full with container host names for the database and the queue only', () => {
    const example = read('.env.example');
    const env = images.renderEnvFull(example);
    expect(env).toContain('DATABASE_URL=postgresql://cloudforge:cloudforge@postgres:5432/cloudforge');
    expect(env).toContain('QUEUE_ENDPOINT=http://elasticmq:9324');
    expect(env).toContain('QUEUE_URL_OPERATIONS=http://elasticmq:9324/000000000000/cloudforge-operations');
    expect(env).toContain(
      'QUEUE_URL_OPERATIONS_DLQ=http://elasticmq:9324/000000000000/cloudforge-operations-dlq',
    );
    expect(env).toContain('LOCAL_DOCKER_ENABLED=false');
    for (const browserUrl of ['API_PUBLIC_URL=http://localhost:4000', 'WEB_ORIGIN=http://localhost:3000']) {
      expect(env).toContain(browserUrl);
    }
    expect(env).toContain('NEXT_PUBLIC_API_URL=http://localhost:4000');
    const exampleLines = example.split('\n').filter((line) => /^[A-Z][A-Z0-9_]*=/.test(line));
    const changed =
      /^(DATABASE_URL|QUEUE_ENDPOINT|QUEUE_URL_OPERATIONS|QUEUE_URL_OPERATIONS_DLQ|LOCAL_DOCKER_ENABLED)=/;
    for (const line of exampleLines.filter((item) => !changed.test(item))) {
      expect(env.split('\n'), line).toContain(line);
    }
  });

  it('refuses to render from an example that lacks an expected key', () => {
    const example = read('.env.example')
      .split('\n')
      .filter((line) => !line.startsWith('DATABASE_URL='))
      .join('\n');
    expect(() => images.renderEnvFull(example)).toThrow('.env.example has no DATABASE_URL');
  });

  it('reads only .env.example, never .env', () => {
    const script = read('scripts/images.mjs');
    expect(script).toContain("'.env.example'");
    expect(script).not.toMatch(/['"`]\.env['"`]/);
  });

  it('is wired as the images:build script and ignores the generated .env.full', () => {
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    expect(pkg.scripts['images:build']).toBe('node scripts/images.mjs build');
    expect(read('.gitignore').split('\n')).toContain('.env.full');
  });
});
