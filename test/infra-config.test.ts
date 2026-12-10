import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

const compose = read('infra/local/compose.yaml');
const elasticmqConf = read('infra/local/elasticmq.conf');
const script = read('scripts/infra.mjs');
const images = JSON.parse(read('infra/local/images.json')) as Record<string, string>;

describe('infra/local/compose.yaml', () => {
  it('pins both images by digest and matches images.json', () => {
    const used = [...compose.matchAll(/^\s+image:\s*(\S+)$/gm)].map((m) => m[1]);
    expect(used).toHaveLength(2);
    for (const image of used) expect(image).toMatch(/^[^@\s]+:[^@\s]+@sha256:[0-9a-f]{64}$/);
    expect(used.sort()).toEqual(Object.values(images).sort());
    expect(Object.keys(images).sort()).toEqual(['elasticmq', 'postgres']);
  });

  it('publishes every port on 127.0.0.1 only', () => {
    const ports = [...compose.matchAll(/^\s+-\s*["'](\S*\d+:\d+)["']$/gm)].map((m) => m[1]);
    expect(ports).toEqual(['127.0.0.1:5432:5432', '127.0.0.1:9324:9324', '127.0.0.1:9325:9325']);
  });

  it('checks Postgres readiness with pg_isready', () => {
    expect(compose).toContain('pg_isready -U cloudforge -d cloudforge');
  });
});

describe('infra/local/elasticmq.conf', () => {
  it('declares both queues and redrives after 5 receives', () => {
    expect(elasticmqConf).toContain('cloudforge-operations-dlq {');
    expect(elasticmqConf).toContain('cloudforge-operations {');
    expect(elasticmqConf).toContain(
      'deadLettersQueue { name = "cloudforge-operations-dlq", maxReceiveCount = 5 }',
    );
  });
});

describe('scripts/infra.mjs', () => {
  it('never uses a shell or exec', () => {
    expect(script).not.toContain('shell: true');
    expect(script).not.toMatch(/\bexec\(|execSync\(/);
    expect(script).toContain('shell: false');
  });

  it('refuses reset without --yes (exit 2) before touching Docker', () => {
    const result = spawnSync(process.execPath, [path.join(root, 'scripts/infra.mjs'), 'reset'], {
      encoding: 'utf8',
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--yes');
  });

  it('rejects unknown commands with exit 2', () => {
    const result = spawnSync(process.execPath, [path.join(root, 'scripts/infra.mjs'), 'bogus'], {
      encoding: 'utf8',
    });
    expect(result.status).toBe(2);
  });
});
