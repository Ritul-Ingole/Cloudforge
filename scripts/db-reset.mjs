#!/usr/bin/env node
// Resets the LOCAL development database, then seeds it: node scripts/db-reset.mjs --yes [--demo]
// Refuses unless the host is local and the database is named "cloudforge". All checks run before
// any child process or database connection is started. Node built-ins only; child processes use
// argv arrays with shell:false and a minimal environment.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DB_PACKAGE = path.join(ROOT, 'packages/db');
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const ALLOWED_DATABASE = 'cloudforge';
// libpq-style parameters that can point a "localhost" URL at another server.
const HOST_OVERRIDES = ['host', 'hostaddr', 'service', 'servicefile'];

/** Returns null when the URL is a local `cloudforge` database, else a reason. Never echoes secrets. */
function refusalReason(raw) {
  if (!URL.canParse(raw)) return 'DATABASE_URL is not a valid URL';
  const url = new URL(raw);
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:')
    return 'DATABASE_URL must be a postgresql:// URL';
  if (!LOCAL_HOSTS.has(url.hostname)) {
    return `refusing to reset host "${url.hostname}": only localhost, 127.0.0.1 and ::1 are allowed`;
  }
  const override = HOST_OVERRIDES.find((name) => url.searchParams.has(name));
  if (override !== undefined) return `refusing a DATABASE_URL with the "${override}" parameter`;
  let database;
  try {
    database = decodeURIComponent(url.pathname.slice(1));
  } catch {
    return 'DATABASE_URL has an invalid database name';
  }
  if (database !== ALLOWED_DATABASE) {
    return `refusing to reset database "${database}": only "${ALLOWED_DATABASE}" may be reset`;
  }
  return null;
}

function databaseUrl() {
  if (!process.env.DATABASE_URL) {
    const envFile = path.join(ROOT, '.env');
    if (existsSync(envFile)) process.loadEnvFile(envFile);
  }
  return process.env.DATABASE_URL;
}

function runNode(args, cwd, url) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd,
      shell: false,
      stdio: 'inherit',
      env: { DATABASE_URL: url, PRISMA_HIDE_UPDATE_MESSAGE: '1', CHECKPOINT_DISABLE: '1' },
    });
    child.on('error', () => resolve(127));
    child.on('close', (code) => resolve(code ?? 1));
  });
}

async function main(args) {
  if (!args.includes('--yes')) {
    console.error(
      'db:reset deletes ALL data in the local "cloudforge" database. Re-run with --yes to confirm.',
    );
    return 2;
  }
  const url = databaseUrl();
  if (!url) {
    console.error('DATABASE_URL is not set. Export it or copy .env.example to .env in the repository root.');
    return 1;
  }
  const reason = refusalReason(url);
  if (reason !== null) {
    console.error(`db:reset: ${reason}`);
    return 1;
  }

  // Prisma 7 has no --skip-seed and does not seed on reset; the seed is its own step below.
  const prismaCli = createRequire(path.join(DB_PACKAGE, 'package.json')).resolve('prisma/build/index.js');
  const resetCode = await runNode([prismaCli, 'migrate', 'reset', '--force'], DB_PACKAGE, url);
  if (resetCode !== 0) return resetCode;

  const tsxCli = createRequire(path.join(ROOT, 'package.json')).resolve('tsx/cli');
  const seedArgs = [
    tsxCli,
    path.join(DB_PACKAGE, 'prisma/seed.ts'),
    ...args.filter((arg) => arg === '--demo'),
  ];
  return runNode(seedArgs, ROOT, url);
}

process.exitCode = await main(process.argv.slice(2));
