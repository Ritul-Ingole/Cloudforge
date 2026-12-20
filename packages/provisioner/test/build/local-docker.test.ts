import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  BuildError,
  OUTPUT_CAP_BYTES,
  buildDockerEnv,
  createLocalDockerBuildExecutor,
  generatePostgresContext,
} from '../../src/index.js';
import type { FakeDocker } from './helpers.js';
import {
  BUILD_KEY,
  IID,
  PG_BASE,
  containerRequest,
  labelsFor,
  makeDeps,
  makeFakeDocker,
  makeLoggedCtx,
  makeSnapshot,
  postgresRequest,
  removeScratch,
  scratch,
  symlink,
} from './helpers.js';

afterAll(() => {
  removeScratch();
});
afterEach(() => vi.unstubAllEnvs());

/** The build's own argv, with the iidfile path replaced by a placeholder (it is a temp path). */
function buildArgv(docker: FakeDocker): string[] {
  const call = docker.calls().find((c) => c.event === 'start' && c.args?.[0] === 'build');
  const argv = [...(call?.args ?? [])];
  const at = argv.indexOf('--iidfile');
  if (at !== -1) argv[at + 1] = 'IIDFILE';
  return argv;
}

function errorOf(promise: Promise<unknown>): Promise<BuildError> {
  return promise.then(
    () => {
      throw new Error('expected the build to fail');
    },
    (error: unknown) => {
      if (!(error instanceof BuildError)) throw error;
      return error;
    },
  );
}

describe('T-BLD-01 trusted repositories and snapshot containment', () => {
  it('T-BLD-01 refuses an untrusted repository before docker starts', async () => {
    const root = scratch();
    const docker = makeFakeDocker(() => ({ build: { iid: IID } }));
    const executor = createLocalDockerBuildExecutor(makeDeps(root, docker));
    const { ctx } = makeLoggedCtx(root);
    const error = await errorOf(
      executor.build(containerRequest(makeSnapshot(root), { repositoryTrusted: false }), ctx),
    );
    expect(error.code).toBe('TRUSTED_REPOSITORY_REQUIRED');
    expect(docker.calls()).toEqual([]);
  });

  it('T-BLD-01 refuses a Dockerfile symlink that points outside the snapshot, before docker starts', async () => {
    const root = scratch();
    const docker = makeFakeDocker(() => ({ build: { iid: IID } }));
    const snap = makeSnapshot(root);
    const outside = path.join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'Dockerfile'), 'FROM scratch\n');
    rmSync(path.join(snap.snapshotDir, 'Dockerfile'));
    symlink(path.join(outside, 'Dockerfile'), path.join(snap.snapshotDir, 'Dockerfile'));
    const executor = createLocalDockerBuildExecutor(makeDeps(root, docker));
    const { ctx } = makeLoggedCtx(root);
    const error = await errorOf(executor.build(containerRequest(snap), ctx));
    expect(error.code).toBe('BUILD_FAILED');
    expect(error.message).toBe('build context outside snapshot');
    expect(docker.calls()).toEqual([]);
  });

  it('T-BLD-01 refuses a context that only shares a name prefix with the snapshot', async () => {
    const root = scratch();
    const docker = makeFakeDocker(() => ({ build: { iid: IID } }));
    const snap = makeSnapshot(root);
    const evil = path.join(root, 'snap-evil');
    mkdirSync(evil);
    writeFileSync(path.join(evil, 'Dockerfile'), 'FROM scratch\n');
    const executor = createLocalDockerBuildExecutor(makeDeps(root, docker));
    const { ctx } = makeLoggedCtx(root);
    const error = await errorOf(executor.build(containerRequest(snap, { contextDir: evil }), ctx));
    expect(error.message).toBe('build context outside snapshot');
    expect(docker.calls()).toEqual([]);
  });

  it('T-BLD-01 refuses a context directory that is a symlink to outside the snapshot', async () => {
    const root = scratch();
    const docker = makeFakeDocker(() => ({ build: { iid: IID } }));
    const snap = makeSnapshot(root);
    const outside = path.join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'Dockerfile'), 'FROM scratch\n');
    symlink(outside, path.join(snap.snapshotDir, 'link'));
    const executor = createLocalDockerBuildExecutor(makeDeps(root, docker));
    const { ctx } = makeLoggedCtx(root);
    const error = await errorOf(
      executor.build(containerRequest(snap, { contextDir: path.join(snap.snapshotDir, 'link') }), ctx),
    );
    expect(error.message).toBe('build context outside snapshot');
    expect(docker.calls()).toEqual([]);
  });
});

describe('T-BLD-02 local docker build executor', () => {
  it('T-BLD-02 runs docker build with the exact argv: resolved paths, one --label per label, last the context', async () => {
    const root = scratch();
    const docker = makeFakeDocker(() => ({ build: { iid: IID } }));
    const snap = makeSnapshot(root);
    const executor = createLocalDockerBuildExecutor(makeDeps(root, docker));
    const { ctx } = makeLoggedCtx(root);
    const request = containerRequest(snap);
    const result = await executor.build(request, ctx);

    const real = realpathSync(snap.snapshotDir);
    const labels = Object.entries(request.labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]);
    expect(buildArgv(docker)).toEqual([
      'build',
      '--pull=false',
      '--progress=plain',
      '--file',
      path.join(real, 'Dockerfile'),
      '--iidfile',
      'IIDFILE',
      ...labels,
      '--build-arg',
      'NODE_ENV=production',
      real,
    ]);
    expect(result.ref).toBe(IID);
    expect(result.digest).toBe(IID);
    expect(result.logBytes).toBeGreaterThanOrEqual(0);
  });

  it('T-BLD-02 gives the build exactly PATH, HOME and DOCKER_BUILDKIT, and no other variable', async () => {
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKIAIOSFODNN7EXAMPLE');
    vi.stubEnv('GITHUB_TOKEN', 'ghp_example');
    vi.stubEnv('TF_LOG', 'TRACE');
    const root = scratch();
    const docker = makeFakeDocker(() => ({ build: { iid: IID } }));
    const executor = createLocalDockerBuildExecutor(makeDeps(root, docker));
    const { ctx } = makeLoggedCtx(root);
    await executor.build(containerRequest(makeSnapshot(root)), ctx);
    const env = docker.calls().find((c) => c.event === 'start' && c.args?.[0] === 'build')?.env ?? {};
    // macOS adds this to every process it starts; the executor does not set it.
    const visible = Object.keys(env).filter((key) => key !== '__CF_USER_TEXT_ENCODING');
    expect(visible.sort()).toEqual(['DOCKER_BUILDKIT', 'HOME', 'PATH']);
    expect(env.DOCKER_BUILDKIT).toBe('1');
    expect(env.HOME).toBe(path.join(root, 'home'));
  });

  it('T-BLD-02 adds DOCKER_HOST only when it is set', () => {
    expect(buildDockerEnv({ path: '/p', home: '/h' })).toEqual({
      PATH: '/p',
      HOME: '/h',
      DOCKER_BUILDKIT: '1',
    });
    expect(buildDockerEnv({ path: '/p', home: '/h', dockerHost: 'unix:///x.sock' })).toEqual({
      PATH: '/p',
      HOME: '/h',
      DOCKER_BUILDKIT: '1',
      DOCKER_HOST: 'unix:///x.sock',
    });
  });

  it('T-BLD-02 times out and escalates past an ignored SIGINT with SIGKILL, killing the processes it started', async () => {
    const root = scratch();
    const docker = makeFakeDocker((dir) => ({
      build: { hang: true, ignoreSigint: true, spawnChild: true, childPidPath: path.join(dir, 'child.pid') },
    }));
    const executor = createLocalDockerBuildExecutor(makeDeps(root, docker, { graceMs: 200 }));
    const { ctx } = makeLoggedCtx(root);
    const started = Date.now();
    const error = await errorOf(
      executor.build(containerRequest(makeSnapshot(root), { timeoutSeconds: 2 }), ctx),
    );
    expect(error.code).toBe('BUILD_TIMEOUT');
    // The fake ignores SIGINT, so the build can only stop by SIGKILL, and so can its child.
    // Node startup alone can take a few hundred ms, so the limit is 2 s and the total stays well under 10 s.
    expect(Date.now() - started).toBeLessThan(10000);
    const childPid = Number(readFileSync(path.join(docker.dir, 'child.pid'), 'utf8'));
    expect(await waitDead(childPid)).toBe(true);
  });

  it('T-BLD-02 cancels a running build with CANCELLED and SIGINT', async () => {
    const root = scratch();
    const docker = makeFakeDocker(() => ({ build: { hang: true } }));
    const executor = createLocalDockerBuildExecutor(makeDeps(root, docker));
    const controller = new AbortController();
    const { ctx } = makeLoggedCtx(root, controller);
    const run = errorOf(executor.build(containerRequest(makeSnapshot(root)), ctx));
    await docker.waitForStart();
    controller.abort();
    const error = await run;
    expect(error.code).toBe('CANCELLED');
    expect(docker.signals()).toEqual(['SIGINT']);
  });

  it('T-BLD-02 keeps reading past the 5 MiB cap and sends one notice, so the build does not stall', async () => {
    const root = scratch();
    const docker = makeFakeDocker(() => ({
      build: { stdoutLines: 1500, lineLength: 4000, exitCode: 0, iid: IID },
    }));
    const executor = createLocalDockerBuildExecutor(makeDeps(root, docker));
    const { ctx, lines } = makeLoggedCtx(root);
    const result = await executor.build(containerRequest(makeSnapshot(root)), ctx);
    expect(result.logBytes).toBeGreaterThan(OUTPUT_CAP_BYTES);
    expect(lines.filter((l) => l.startsWith('[output truncated'))).toHaveLength(1);
  });

  it('T-BLD-02 sends sanitized output lines to the log', async () => {
    const root = scratch();
    const docker = makeFakeDocker(() => ({
      build: { stderr: 'step 1 token=abc123 password=hunter2\n', exitCode: 0, iid: IID },
    }));
    const executor = createLocalDockerBuildExecutor(makeDeps(root, docker));
    const { ctx, lines } = makeLoggedCtx(root);
    await executor.build(containerRequest(makeSnapshot(root)), ctx);
    expect(lines.join('\n')).not.toContain('abc123');
    expect(lines.join('\n')).not.toContain('hunter2');
    expect(lines.join('\n')).toContain('[REDACTED]');
  });

  it('T-BLD-02 maps a non-zero build exit to BUILD_FAILED with the last 200 log lines', async () => {
    const root = scratch();
    const stderr = Array.from({ length: 250 }, (_, i) => `line ${String(i)}`).join('\n') + '\n';
    const docker = makeFakeDocker(() => ({ build: { stderr, exitCode: 1 } }));
    const executor = createLocalDockerBuildExecutor(makeDeps(root, docker));
    const { ctx } = makeLoggedCtx(root);
    const error = await errorOf(executor.build(containerRequest(makeSnapshot(root)), ctx));
    expect(error.code).toBe('BUILD_FAILED');
    expect(error.logTail).toHaveLength(200);
    expect(error.logTail[199]).toBe('line 249');
  });

  it('T-BLD-02 maps an unreachable daemon to BUILD_INFRA_ERROR', async () => {
    const root = scratch();
    for (const stderr of [
      'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n',
      'failed to connect to the docker API at unix:///var/run/docker.sock\n',
    ]) {
      const docker = makeFakeDocker(() => ({ build: { stderr, exitCode: 1 } }));
      const executor = createLocalDockerBuildExecutor(makeDeps(root, docker));
      const { ctx } = makeLoggedCtx(root);
      const error = await errorOf(executor.build(containerRequest(makeSnapshot(root)), ctx));
      expect(error.code).toBe('BUILD_INFRA_ERROR');
    }
  });

  it('T-BLD-02 maps a missing docker binary to BUILD_INFRA_ERROR', async () => {
    const root = scratch();
    const docker = makeFakeDocker(() => ({ build: { iid: IID } }));
    const executor = createLocalDockerBuildExecutor(
      makeDeps(root, docker, { dockerBin: '/nonexistent/docker' }),
    );
    const { ctx } = makeLoggedCtx(root);
    const error = await errorOf(executor.build(containerRequest(makeSnapshot(root)), ctx));
    expect(error.code).toBe('BUILD_INFRA_ERROR');
  });

  it('T-BLD-02 builds even when the image already exists: reuse is the caller’s decision', async () => {
    const root = scratch();
    const docker = makeFakeDocker(() => ({ image: { exitCode: 0 }, build: { iid: IID } }));
    const executor = createLocalDockerBuildExecutor(makeDeps(root, docker));
    const { ctx } = makeLoggedCtx(root);
    await executor.build(containerRequest(makeSnapshot(root)), ctx);
    const commands = docker
      .calls()
      .filter((c) => c.event === 'start')
      .map((c) => c.args?.[0]);
    expect(commands).toEqual(['build']);
  });

  it('T-BLD-02 rejects an iidfile that is not a sha256 image ID', async () => {
    const root = scratch();
    const docker = makeFakeDocker(() => ({ build: { iid: 'not-an-id', exitCode: 0 } }));
    const executor = createLocalDockerBuildExecutor(makeDeps(root, docker));
    const { ctx } = makeLoggedCtx(root);
    const error = await errorOf(executor.build(containerRequest(makeSnapshot(root)), ctx));
    expect(error.code).toBe('BUILD_FAILED');
  });

  it('T-BLD-02 refuses a label value with a newline before docker starts', async () => {
    const root = scratch();
    const docker = makeFakeDocker(() => ({ build: { iid: IID } }));
    const executor = createLocalDockerBuildExecutor(makeDeps(root, docker));
    const { ctx } = makeLoggedCtx(root);
    const labels = { ...labelsFor('api'), 'cloudforge.org': 'a\nb' };
    const error = await errorOf(executor.build(containerRequest(makeSnapshot(root), { labels }), ctx));
    expect(error.code).toBe('BUILD_FAILED');
    expect(docker.calls()).toEqual([]);
  });

  it('T-BLD-02 exists() is true for an inspected image and false for a missing one', async () => {
    const root = scratch();
    const present = makeFakeDocker(() => ({ image: { exitCode: 0 } }));
    const missing = makeFakeDocker(() => ({ image: { exitCode: 1 } }));
    const ref = { component: 'api', kind: 'container' as const, buildKey: BUILD_KEY, ref: IID, digest: IID };
    expect(await createLocalDockerBuildExecutor(makeDeps(root, present)).exists(ref)).toBe(true);
    expect(await createLocalDockerBuildExecutor(makeDeps(root, missing)).exists(ref)).toBe(false);
    expect(present.calls().find((c) => c.args?.[0] === 'image')?.args).toEqual(['image', 'inspect', IID]);
  });

  it('T-BLD-02 exists() refuses a reference that is not a sha256 image ID before docker starts', async () => {
    const root = scratch();
    const docker = makeFakeDocker(() => ({ image: { exitCode: 0 } }));
    const executor = createLocalDockerBuildExecutor(makeDeps(root, docker));
    const bad = {
      component: 'api',
      kind: 'container' as const,
      buildKey: BUILD_KEY,
      ref: 'x',
      digest: 'sha256:xyz',
    };
    await expect(executor.exists(bad)).rejects.toMatchObject({ code: 'BUILD_FAILED' });
    expect(docker.calls()).toEqual([]);
  });

  it('T-BLD-02 exists() throws BUILD_INFRA_ERROR when the daemon is down', async () => {
    const root = scratch();
    const docker = makeFakeDocker(() => ({
      image: { exitCode: 1, stderr: 'Cannot connect to the Docker daemon at unix:///x\n' },
    }));
    const executor = createLocalDockerBuildExecutor(makeDeps(root, docker));
    const ref = { component: 'api', kind: 'container' as const, buildKey: BUILD_KEY, ref: IID, digest: IID };
    await expect(executor.exists(ref)).rejects.toMatchObject({ code: 'BUILD_INFRA_ERROR' });
  });

  it('T-BLD-02 refuses an unpinned Postgres base image when the executor is created', () => {
    const root = scratch();
    const docker = makeFakeDocker(() => ({}));
    expect(() =>
      createLocalDockerBuildExecutor(makeDeps(root, docker, { postgresBaseImage: 'postgres:17' })),
    ).toThrow(BuildError);
  });
});

describe('T-BLD-02 Postgres images', () => {
  it('T-BLD-02 pulls the base only when docker image inspect misses, then builds with --pull=false', async () => {
    const root = scratch();
    const docker = makeFakeDocker(() => ({
      image: { exitCode: 1 },
      pull: { exitCode: 0 },
      build: { iid: IID },
    }));
    const dir = path.join(root, 'pg');
    await generatePostgresContext(dir, PG_BASE, null);
    const executor = createLocalDockerBuildExecutor(makeDeps(root, docker));
    const { ctx } = makeLoggedCtx(root);
    await executor.build(postgresRequest(dir), ctx);
    const commands = docker
      .calls()
      .filter((c) => c.event === 'start')
      .map((c) => c.args?.[0]);
    expect(commands).toEqual(['image', 'pull', 'build']);
    expect(docker.calls().find((c) => c.args?.[0] === 'pull')?.args).toEqual(['pull', PG_BASE]);
    expect(buildArgv(docker)).toContain('--pull=false');
  });

  it('T-BLD-02 skips the pull when the Postgres base is already present', async () => {
    const root = scratch();
    const docker = makeFakeDocker(() => ({ image: { exitCode: 0 }, build: { iid: IID } }));
    const dir = path.join(root, 'pg');
    await generatePostgresContext(dir, PG_BASE, null);
    const executor = createLocalDockerBuildExecutor(makeDeps(root, docker));
    const { ctx } = makeLoggedCtx(root);
    await executor.build(postgresRequest(dir), ctx);
    const commands = docker
      .calls()
      .filter((c) => c.event === 'start')
      .map((c) => c.args?.[0]);
    expect(commands).toEqual(['image', 'build']);
  });

  it('T-BLD-02 maps a failed base pull to BUILD_INFRA_ERROR and does not build', async () => {
    const root = scratch();
    const docker = makeFakeDocker(() => ({
      image: { exitCode: 1 },
      pull: { exitCode: 1 },
      build: { iid: IID },
    }));
    const dir = path.join(root, 'pg');
    await generatePostgresContext(dir, PG_BASE, null);
    const executor = createLocalDockerBuildExecutor(makeDeps(root, docker));
    const { ctx } = makeLoggedCtx(root);
    const error = await errorOf(executor.build(postgresRequest(dir), ctx));
    expect(error.code).toBe('BUILD_INFRA_ERROR');
    expect(docker.calls().some((c) => c.args?.[0] === 'build')).toBe(false);
  });
});

async function waitDead(pid: number, ms = 3000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}
