import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '@cloudforge/core';
import type { ContainerBuildRequest, LocalDockerDeps, PostgresBuildRequest } from '../../src/index.js';
import { imageLabels } from '../../src/index.js';
import { makeCtx } from '../helpers.js';

const FAKE_DOCKER = fileURLToPath(new URL('../../../test-utils/src/fake-docker.mjs', import.meta.url));

export const ORG = '0193f6a2-0000-7000-8000-000000000001';
export const ENV = '0193f6a2-0000-7000-8000-0000000000e1';
export const COMMIT = 'b'.repeat(40);
export const BUILD_KEY = 'b'.repeat(64);
export const IID = `sha256:${'c'.repeat(64)}`;
export const PG_BASE = `postgres:17-alpine@sha256:${'d'.repeat(64)}`;

export type FakeCall = { event: string; args?: string[]; env?: Record<string, string>; signal?: string };

export type FakeDocker = {
  dir: string;
  bin: string;
  calls(): FakeCall[];
  signals(): string[];
  /** Resolves once the fake has registered its signal handler and logged its start. */
  waitForStart(): Promise<void>;
};

/** Writes a wrapper for the fake Docker CLI. `build` receives the scratch directory for scenario files. */
export function makeFakeDocker(build: (dir: string) => Record<string, unknown>): FakeDocker {
  const dir = mkdtempSync(path.join(tmpdir(), 'cf-docker-'));
  const logPath = path.join(dir, 'calls.log');
  const scenarioPath = path.join(dir, 'scenario.json');
  writeFileSync(scenarioPath, JSON.stringify({ ...build(dir), logPath }));
  const bin = path.join(dir, 'docker');
  writeFileSync(
    bin,
    `#!/bin/sh\nexec /usr/bin/env -u PWD -u SHLVL -u OLDPWD -u _ '${process.execPath}' '${FAKE_DOCKER}' '--fake-scenario=${scenarioPath}' "$@"\n`,
  );
  chmodSync(bin, 0o755);
  const read = (): FakeCall[] =>
    !existsSync(logPath)
      ? []
      : readFileSync(logPath, 'utf8')
          .split('\n')
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as FakeCall);
  return {
    dir,
    bin,
    calls: read,
    signals: () =>
      read()
        .filter((c) => c.event === 'signal')
        .map((c) => String(c.signal)),
    async waitForStart() {
      const until = Date.now() + 5000;
      while (!read().some((c) => c.event === 'start')) {
        if (Date.now() > until) throw new Error('fake docker did not start');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
  };
}

const scratchDirs: string[] = [];
export function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cf-build-'));
  scratchDirs.push(dir);
  return dir;
}
export function removeScratch(): void {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export type Snapshot = { snapshotDir: string; contextDir: string };

/** A snapshot directory with a Dockerfile. Its real path is used, so argv comparisons hold on macOS. */
export function makeSnapshot(root: string): Snapshot {
  const snapshotDir = path.join(root, 'snap');
  mkdirSync(snapshotDir, { recursive: true });
  writeFileSync(path.join(snapshotDir, 'Dockerfile'), 'FROM scratch\n');
  return { snapshotDir, contextDir: snapshotDir };
}

export function symlink(target: string, link: string): void {
  symlinkSync(target, link);
}

export function labelsFor(component: string, buildKey = BUILD_KEY): Record<string, string> {
  return imageLabels({ organizationId: ORG, environmentId: ENV, component, buildKey, commitSha: COMMIT });
}

export function containerRequest(
  snap: Snapshot,
  over: Partial<ContainerBuildRequest> = {},
): ContainerBuildRequest {
  return {
    kind: 'container',
    buildKey: BUILD_KEY,
    component: 'api',
    snapshotDir: snap.snapshotDir,
    contextDir: snap.contextDir,
    dockerfile: 'Dockerfile',
    labels: labelsFor('api'),
    timeoutSeconds: 60,
    repositoryTrusted: true,
    ...over,
  };
}

export function postgresRequest(dir: string, over: Partial<PostgresBuildRequest> = {}): PostgresBuildRequest {
  return {
    kind: 'postgres',
    buildKey: BUILD_KEY,
    component: 'db',
    contextDir: dir,
    dockerfile: 'Dockerfile',
    labels: labelsFor('db'),
    timeoutSeconds: 60,
    ...over,
  };
}

export function makeDeps(
  dataDir: string,
  docker: FakeDocker,
  over: Partial<LocalDockerDeps> = {},
): LocalDockerDeps {
  const home = path.join(dataDir, 'home');
  mkdirSync(home, { recursive: true });
  return {
    dockerBin: docker.bin,
    dataDir,
    logger: createLogger({ service: 'script', level: 'silent' }),
    postgresBaseImage: PG_BASE,
    home,
    path: '/usr/bin:/bin',
    graceMs: 200,
    ...over,
  };
}

/** A context whose log lines are collected in `lines`. The caller owns the controller, so it can cancel. */
export function makeLoggedCtx(dataDir: string, controller: AbortController = new AbortController()) {
  const lines: string[] = [];
  const { ctx } = makeCtx(dataDir, {
    signal: controller.signal,
    log: (_level: string, message: string) => {
      lines.push(message);
      return Promise.resolve();
    },
  });
  return { ctx, controller, lines };
}

export const realOf = (p: string): string => realpathSync(p);
