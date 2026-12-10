#!/usr/bin/env node
// Local infrastructure helper: node scripts/infra.mjs <up|down|reset|status> [--yes]
// Node built-ins only. Child processes use argv arrays with shell:false.
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const COMPOSE_FILE = fileURLToPath(new URL('../infra/local/compose.yaml', import.meta.url));
const COMPOSE = ['compose', '-f', COMPOSE_FILE];
const QUEUES_URL = 'http://localhost:9324/?Action=ListQueues';
const QUEUE_NAMES = ['cloudforge-operations', 'cloudforge-operations-dlq'];
const PORTS = { postgres: 5432, elasticmq: 9324 };

/** Runs a command; resolves { code, out } and never rejects (a missing binary gives code 127). */
function run(cmd, args, { inherit = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { shell: false, stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout?.on('data', (d) => (out += d));
    child.stderr?.on('data', (d) => (out += d));
    child.on('error', () => resolve({ code: 127, out }));
    child.on('close', (code) => resolve({ code: code ?? 1, out }));
  });
}

function portBusy(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    socket.setTimeout(1000);
    socket.on('connect', () => (socket.destroy(), resolve(true)));
    socket.on('timeout', () => (socket.destroy(), resolve(false)));
    socket.on('error', () => resolve(false));
  });
}

async function queuesListed() {
  try {
    const res = await fetch(QUEUES_URL, { signal: AbortSignal.timeout(3000) });
    const body = await res.text();
    const missing = QUEUE_NAMES.filter((name) => !new RegExp(`/${name}<`).test(body));
    return {
      ok: res.ok && missing.length === 0,
      detail: missing.length ? `missing: ${missing.join(', ')}` : QUEUE_NAMES.join(', '),
    };
  } catch {
    return { ok: false, detail: 'no response on :9324' };
  }
}

async function dockerRunning() {
  const { code } = await run('docker', ['version', '--format', '{{.Server.Version}}']);
  if (code !== 0) console.error('Docker is not running (or not installed). Start Docker Desktop and retry.');
  return code === 0;
}

async function up() {
  if (!(await dockerRunning())) return 1;
  const { code } = await run('docker', [...COMPOSE, 'up', '-d', '--wait'], { inherit: true });
  if (code !== 0) {
    for (const [name, port] of Object.entries(PORTS)) {
      if (await portBusy(port))
        console.error(
          `Port ${port} (${name}) is busy. Stop whatever uses it; ports are not changed automatically.`,
        );
    }
    return 1;
  }
  // The elasticmq image has no health check; wait until both queues exist.
  for (let i = 0; i < 30; i++) {
    if ((await queuesListed()).ok) return 0;
    await new Promise((r) => setTimeout(r, 1000));
  }
  console.error('ElasticMQ did not list both queues within 30 s.');
  return 1;
}

async function down(extra = []) {
  if (!(await dockerRunning())) return 1;
  return (await run('docker', [...COMPOSE, 'down', ...extra], { inherit: true })).code;
}

async function reset(args) {
  if (!args.includes('--yes')) {
    console.error('reset deletes all local Postgres and queue data. Re-run with --yes to confirm.');
    return 2;
  }
  const code = await down(['-v']);
  return code === 0 ? up() : code;
}

async function status() {
  const rows = [];
  const docker = await run('docker', ['version', '--format', '{{.Server.Version}}']);
  rows.push([
    'docker',
    docker.code === 0 ? 'OK' : 'UNAVAILABLE',
    docker.code === 0 ? `engine ${docker.out.trim()}` : 'not running',
  ]);

  let pgOk = false;
  if (docker.code === 0) {
    const pg = await run('docker', [
      ...COMPOSE,
      'exec',
      '-T',
      'postgres',
      'pg_isready',
      '-U',
      'cloudforge',
      '-d',
      'cloudforge',
    ]);
    pgOk = pg.code === 0;
    rows.push([
      'postgres',
      pgOk ? 'OK' : 'DOWN',
      pgOk ? pg.out.trim() : 'container not running or not ready',
    ]);
  } else {
    rows.push(['postgres', 'DOWN', 'docker unavailable']);
  }
  const mq = await queuesListed();
  rows.push(['elasticmq', mq.ok ? 'OK' : 'DOWN', mq.detail]);

  const tf = await run('terraform', ['version', '-json']);
  let tfVersion = 'not installed';
  if (tf.code === 0) {
    try {
      tfVersion = `v${JSON.parse(tf.out).terraform_version}`;
    } catch {
      tfVersion = 'installed';
    }
  }
  rows.push(['terraform', tf.code === 0 ? 'OK' : 'UNAVAILABLE', tfVersion]);

  for (const [name, ok] of [
    ['postgres', pgOk],
    ['elasticmq', mq.ok],
  ]) {
    if (!ok && (await portBusy(PORTS[name])))
      rows.push([name, 'PORT BUSY', `port ${PORTS[name]} is open (another process, or still starting)`]);
  }
  for (const [name, state, detail] of rows) console.log(`${name.padEnd(10)} ${state.padEnd(12)} ${detail}`);
  return pgOk && mq.ok ? 0 : 1;
}

const [cmd, ...args] = process.argv.slice(2);
const commands = { up, down: () => down(), reset: () => reset(args), status };
const handler = commands[cmd ?? ''];
if (!handler) {
  console.error('usage: node scripts/infra.mjs <up|down|reset|status> [--yes]');
  process.exit(2);
}
process.exit(await handler());
