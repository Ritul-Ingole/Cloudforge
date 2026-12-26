import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, relative, sep } from 'node:path';
import { parseEnv } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '../../..');
const WEB = join(ROOT, 'apps/web');
const NEXT_DIR = join(WEB, '.next');
const SECRET_NAMES = ['SESSION_SECRET', 'SECRETS_ENCRYPTION_KEY', 'API_KEY_PEPPER', 'DATABASE_URL'];
const OUTPUT_CAP = 2_000_000;

// The build child gets these (and nothing else from this process) so the scan below can prove that
// environment variables are not inlined into the bundle.
const CANARIES = Object.fromEntries(
  SECRET_NAMES.map((name) => [name, `canary-${name.toLowerCase()}-4f9a1c2e7b`]),
);

function runBuild(): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('pnpm', ['--filter', '@cloudforge/web', 'build'], {
      cwd: ROOT,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env['PATH'] ?? '',
        HOME: process.env['HOME'] ?? '',
        NODE_ENV: 'production',
        NEXT_TELEMETRY_DISABLED: '1',
        ...CANARIES,
      },
    });
    let output = '';
    const collect = (chunk: Buffer) => {
      if (output.length < OUTPUT_CAP) output += chunk.toString('utf8');
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, output });
    });
  });
}

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile()) yield path;
  }
}

function devSecretValues(): Record<string, string> {
  const example = parseEnv(readFileSync(join(ROOT, '.env.example'), 'utf8'));
  return Object.fromEntries(SECRET_NAMES.map((name) => [name, example[name] ?? '']));
}

let build: { code: number | null; output: string };

beforeAll(async () => {
  build = await runBuild();
}, 300_000);

describe('next build', () => {
  it('completes and produces the standalone server', () => {
    expect(build.code, build.output.slice(-2000)).toBe(0);
    expect(existsSync(join(NEXT_DIR, 'BUILD_ID'))).toBe(true);
    expect(existsSync(join(NEXT_DIR, 'standalone'))).toBe(true);
  }, 300_000);

  it('does not put any server secret into the build output', () => {
    const secrets = { ...devSecretValues(), ...CANARIES };
    for (const [name, value] of Object.entries(secrets)) {
      expect(value.length, `${name} must have a value to scan for`).toBeGreaterThan(8);
    }
    let scanned = 0;
    for (const file of walk(NEXT_DIR)) {
      const content = readFileSync(file);
      scanned += 1;
      for (const [name, value] of Object.entries(secrets)) {
        expect(content.includes(value), `${name} value found in ${file.slice(NEXT_DIR.length)}`).toBe(false);
      }
    }
    expect(scanned).toBeGreaterThan(20);
  }, 120_000);

  it('gives the browser bundle the API URL', () => {
    const chunks = [...walk(join(NEXT_DIR, 'static'))].filter((file) => file.endsWith('.js'));
    expect(chunks.some((file) => readFileSync(file, 'utf8').includes('http://localhost:4000'))).toBe(true);
  });

  it('sends the Content-Security-Policy and the other security headers (T-SEC-06)', () => {
    const manifest = JSON.parse(readFileSync(join(NEXT_DIR, 'routes-manifest.json'), 'utf8')) as {
      headers: { headers: { key: string; value: string }[] }[];
    };
    const headers = new Map(manifest.headers.flatMap((rule) => rule.headers.map((h) => [h.key, h.value])));
    const csp = headers.get('Content-Security-Policy') ?? '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("connect-src 'self' http://localhost:4000");
    expect(csp).toContain("img-src 'self' https://avatars.githubusercontent.com data:");
    expect(csp).toContain("script-src 'self' 'unsafe-inline'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('unsafe-eval');
    expect(headers.get('X-Content-Type-Options')).toBe('nosniff');
  });
});

/** Asks the OS for an unused TCP port on 127.0.0.1. The test does not use a fixed port. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => {
        resolve(port);
      });
    });
  });
}

async function waitForServer(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      await fetch(url, { redirect: 'manual' });
      return;
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw new Error(`server did not answer at ${url}: ${String(lastError)}`);
}

describe('standalone server (T-SEC-06, web part)', () => {
  const standalone = join(NEXT_DIR, 'standalone', 'apps', 'web');
  const staticDir = join(NEXT_DIR, 'static');
  let child: ChildProcess | undefined;
  let base = '';
  let chunkUrlPath = '';

  beforeAll(async () => {
    // The same copy apps/web/Dockerfile makes: server.js serves .next/static only from the standalone tree.
    cpSync(staticDir, join(standalone, '.next', 'static'), { recursive: true });
    const port = await freePort();
    base = `http://127.0.0.1:${String(port)}`;
    // Only what the server needs: no secrets in its environment.
    child = spawn(process.execPath, ['server.js'], {
      cwd: standalone,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env['PATH'] ?? '',
        HOME: process.env['HOME'] ?? '',
        NODE_ENV: 'production',
        NEXT_TELEMETRY_DISABLED: '1',
        HOSTNAME: '127.0.0.1',
        PORT: String(port),
      },
    });
    child.stdout?.resume();
    child.stderr?.resume();
    await waitForServer(`${base}/`, 60_000);
    const chunk = [...walk(staticDir)].find((file) => file.endsWith('.js'));
    expect(chunk, 'a static JS chunk exists').toBeDefined();
    chunkUrlPath = `/_next/static/${relative(staticDir, chunk ?? '')
      .split(sep)
      .join('/')}`;
  }, 120_000);

  afterAll(() => {
    child?.kill();
  });

  it('T-SEC-06 sends the CSP with frame-ancestors and nosniff from the running server', async () => {
    const res = await fetch(`${base}/`, { redirect: 'manual' });
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('unsafe-eval');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('T-SEC-06 serves a static chunk with status 200 and the same security headers', async () => {
    const res = await fetch(`${base}${chunkUrlPath}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });
});
