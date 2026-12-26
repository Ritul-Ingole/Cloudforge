#!/usr/bin/env node
// Optional local observability stack: node scripts/infra-obs.mjs <up|down>
// Collector (OTLP HTTP :4318), Prometheus (:9090), Grafana (:3001), Jaeger (:16686), all on 127.0.0.1.
// It is its own Compose project (`cloudforge-obs`), so `pnpm infra:down` and `pnpm infra:reset` never touch it.
// Node built-ins only. Child processes use argv arrays with shell:false.
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const COMPOSE_FILE = fileURLToPath(new URL('../infra/local/observability/compose.yaml', import.meta.url));
const COMPOSE = ['compose', '-f', COMPOSE_FILE];
const PORTS = { collector: 4318, prometheus: 9090, grafana: 3001, jaeger: 16686 };
const READY = [
  ['prometheus', 'http://127.0.0.1:9090/-/ready'],
  ['grafana', 'http://127.0.0.1:3001/api/health'],
  ['jaeger', 'http://127.0.0.1:16686/'],
];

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

async function responds(url) {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
}

async function dockerRunning() {
  const { code } = await run('docker', ['version', '--format', '{{.Server.Version}}']);
  if (code !== 0) console.error('Docker is not running (or not installed). Start Docker Desktop and retry.');
  return code === 0;
}

async function up() {
  if (!(await dockerRunning())) return 1;
  const busy = [];
  for (const [name, port] of Object.entries(PORTS)) if (await portBusy(port)) busy.push(`${name} (${port})`);
  if (busy.length > 0) {
    console.error(
      `Port(s) busy: ${busy.join(', ')}. Stop whatever uses them; ports are not changed automatically.`,
    );
    return 1;
  }
  const { code } = await run('docker', [...COMPOSE, 'up', '-d'], { inherit: true });
  if (code !== 0) return 1;
  for (let i = 0; i < 180; i++) {
    const states = await Promise.all(READY.map(([, url]) => responds(url)));
    if (states.every(Boolean) && (await portBusy(PORTS.collector))) {
      console.log('Observability stack is up.');
      console.log('  Set OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 for the API and worker.');
      console.log(
        '  Grafana http://localhost:3001  Prometheus http://localhost:9090  Jaeger http://localhost:16686',
      );
      return 0;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  console.error('The observability stack did not become ready within 180 s (docker compose ps shows why).');
  return 1;
}

async function down() {
  if (!(await dockerRunning())) return 1;
  return (await run('docker', [...COMPOSE, 'down'], { inherit: true })).code;
}

const [cmd] = process.argv.slice(2);
const handler = { up, down }[cmd ?? ''];
if (!handler) {
  console.error('usage: node scripts/infra-obs.mjs <up|down>');
  process.exit(2);
}
process.exit(await handler());
