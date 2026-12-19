import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import type { NextConfig } from 'next';

// The browser bundle receives exactly one setting: NEXT_PUBLIC_API_URL (CONFIGURATION section 1).
// When it is not already set, read ONLY that key from the repository-root .env. The rest of the file
// (session secret, encryption key, database URL) is never loaded into this process.
function apiUrl(): string {
  let value = process.env.NEXT_PUBLIC_API_URL;
  if (value === undefined) {
    try {
      const file = readFileSync(new URL('../../.env', import.meta.url), 'utf8');
      value = parseEnv(file).NEXT_PUBLIC_API_URL;
    } catch {
      value = undefined;
    }
  }
  return new URL(value ?? 'http://localhost:4000').origin;
}

const API_URL = apiUrl();
const isDev = process.env.NODE_ENV === 'development';

// Known gap (SECURITY_RULES section 2 asks for `script-src 'self'`): Next.js emits inline bootstrap
// scripts, so production needs 'unsafe-inline' until per-request nonces are added (planned later).
// 'unsafe-eval' and the HMR websocket are allowed ONLY in development. style-src needs
// 'unsafe-inline' for React Flow and Next style tags.
function contentSecurityPolicy(): string {
  const scriptSrc = ["'self'", "'unsafe-inline'", ...(isDev ? ["'unsafe-eval'"] : [])];
  const connectSrc = ["'self'", API_URL, ...(isDev ? ['ws://localhost:3000'] : [])];
  return [
    "default-src 'self'",
    `connect-src ${connectSrc.join(' ')}`,
    "img-src 'self' https://avatars.githubusercontent.com data:",
    "style-src 'self' 'unsafe-inline'",
    `script-src ${scriptSrc.join(' ')}`,
    "frame-ancestors 'none'",
  ].join('; ');
}

const config: NextConfig = {
  output: 'standalone',
  outputFileTracingRoot: fileURLToPath(new URL('../../', import.meta.url)),
  transpilePackages: ['@cloudforge/api-client', '@cloudforge/contracts', '@cloudforge/spec'],
  env: { NEXT_PUBLIC_API_URL: API_URL },
  poweredByHeader: false,
  // The workspace packages import siblings as './file.js' (NodeNext style) while the files are .ts.
  // Webpack needs this alias to find them; Turbopack has no equivalent, so dev and build run with
  // `--webpack` (see package.json).
  webpack(webpackConfig: { resolve?: { extensionAlias?: Record<string, string[]> } }) {
    webpackConfig.resolve ??= {};
    webpackConfig.resolve.extensionAlias = { '.js': ['.ts', '.tsx', '.js'] };
    return webpackConfig;
  },
  headers() {
    return Promise.resolve([
      {
        source: '/:path*',
        headers: [
          { key: 'Content-Security-Policy', value: contentSecurityPolicy() },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        ],
      },
    ]);
  },
};

export default config;
