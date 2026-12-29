import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { isAbsolute, join, sep } from 'node:path';
import type { Logger } from '@cloudforge/core';
import type { AdapterContext, ImageRef } from '../types.js';
import { checkLabels } from './labels.js';
import { PINNED_BASE } from './postgres-image.js';
import { runDocker, type DockerRunResult } from './docker-cli.js';
import {
  BuildError,
  LOG_TAIL_LINES,
  type BuildExecutor,
  type BuildRequest,
  type BuildResult,
} from './types.js';

/**
 * The local build executor (BUILD_MODEL section 3). It runs `docker build` with argv only, the child
 * environment from `buildDockerEnv`, and the time and output limits. It never reuses an image: the caller
 * decides reuse with the artifacts row and `exists(ref)`.
 *
 * @see docs/specs/BUILD_MODEL.md#3-local-executor-local_docker
 * @see docs/architecture/adr/ADR-0010-build-model.md
 */

const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const PULL_TIMEOUT_MS = 300_000;
const INSPECT_TIMEOUT_MS = 30_000;
const DEFAULT_GRACE_MS = 10_000;

export type LocalDockerDeps = {
  /** Default `docker`, looked up on `path`. */
  dockerBin?: string;
  /** Used only when set. */
  dockerHost?: string;
  /** Scratch directory root: build files go in `<dataDir>/work/`, created 0700. */
  dataDir: string;
  logger: Logger;
  /** Digest-pinned Postgres base image, from infra/local/images.json. */
  postgresBaseImage: string;
  /**
   * The caller's real HOME. The Docker CLI reads its context and credential settings from `$HOME/.docker`,
   * so a scratch HOME breaks the daemon connection on Docker Desktop.
   */
  home: string;
  /** The caller's PATH, so `docker` and `buildx` are found. */
  path: string;
  /** Seconds between SIGINT and SIGKILL. Default 10 s. Injectable for tests. */
  graceMs?: number;
};

/**
 * The child environment: exactly PATH, HOME and DOCKER_BUILDKIT=1, plus DOCKER_HOST only when set. No other
 * variable reaches the build, so no cloud or Git credential does.
 */
export function buildDockerEnv(
  deps: Pick<LocalDockerDeps, 'path' | 'home' | 'dockerHost'>,
): Record<string, string> {
  const env: Record<string, string> = { PATH: deps.path, HOME: deps.home, DOCKER_BUILDKIT: '1' };
  if (deps.dockerHost !== undefined) env.DOCKER_HOST = deps.dockerHost;
  return env;
}

export function createLocalDockerBuildExecutor(deps: LocalDockerDeps): BuildExecutor {
  if (!PINNED_BASE.test(deps.postgresBaseImage)) {
    throw new BuildError('BUILD_FAILED', 'postgres base image must be pinned by sha256 digest');
  }
  const bin = deps.dockerBin ?? 'docker';
  const env = buildDockerEnv(deps);
  const graceMs = deps.graceMs ?? DEFAULT_GRACE_MS;
  const neverAborted = (): AbortSignal => new AbortController().signal;

  const run = (
    argv: string[],
    timeoutMs: number,
    signal: AbortSignal,
    onLine: (line: string) => void,
    captureStdout = false,
  ) => runDocker({ bin, argv, env, signal, timeoutMs, graceMs, onLine, captureStdout });

  /** Pulls the Postgres base only when it is missing. The pull is anonymous; no credentials are used. */
  async function ensureBase(signal: AbortSignal, onLine: (line: string) => void): Promise<void> {
    const base = deps.postgresBaseImage;
    const inspect = await run(
      ['image', 'inspect', base],
      INSPECT_TIMEOUT_MS,
      neverAborted(),
      () => undefined,
    );
    if (inspect.exitCode === 0) return;
    if (inspect.daemonDown || inspect.spawnFailed || inspect.interrupted !== null) {
      throw new BuildError(
        'BUILD_INFRA_ERROR',
        'docker is not reachable while checking the postgres base image',
      );
    }
    const pull = await run(['pull', base], PULL_TIMEOUT_MS, signal, onLine);
    if (pull.interrupted === 'cancel') throw new BuildError('CANCELLED', 'build was cancelled');
    if (pull.exitCode !== 0 || pull.spawnFailed || pull.daemonDown || pull.interrupted !== null) {
      throw new BuildError('BUILD_INFRA_ERROR', 'could not pull the postgres base image');
    }
  }

  return {
    async build(req: BuildRequest, ctx: AdapterContext): Promise<BuildResult> {
      const started = Date.now();
      if (req.kind === 'container' && !req.repositoryTrusted) {
        throw new BuildError('TRUSTED_REPOSITORY_REQUIRED', 'the repository is not trusted for builds');
      }
      if (!Number.isFinite(req.timeoutSeconds) || req.timeoutSeconds <= 0) {
        throw new BuildError('BUILD_FAILED', 'timeoutSeconds must be a positive number');
      }
      checkLabels(req.labels);
      // Containment runs before anything is spawned.
      const root = req.kind === 'container' ? req.snapshotDir : req.contextDir;
      const paths = await resolveInside(root, req.contextDir, req.dockerfile);

      const scratch = await makeScratch(deps.dataDir);
      const tail: string[] = [];
      let logChain: Promise<void> = Promise.resolve();
      const onLine = (line: string): void => {
        tail.push(line);
        if (tail.length > LOG_TAIL_LINES) tail.shift();
        logChain = logChain.then(() => ctx.log('info', line));
      };
      try {
        if (req.kind === 'postgres') await ensureBase(ctx.signal, onLine);

        const iidFile = join(scratch, 'iid');
        const argv = [
          'build',
          '--pull=false',
          '--progress=plain',
          '--file',
          paths.dockerfile,
          '--iidfile',
          iidFile,
        ];
        for (const [key, value] of Object.entries(req.labels)) argv.push('--label', `${key}=${value}`);
        argv.push('--build-arg', 'NODE_ENV=production', paths.context);

        const result = await run(argv, req.timeoutSeconds * 1000, ctx.signal, onLine);
        await logChain;
        assertBuildSucceeded(result, tail);

        const id = (await readFile(iidFile, 'utf8')).trim();
        if (!IMAGE_ID.test(id))
          throw new BuildError('BUILD_FAILED', 'docker build did not write a sha256 image ID', tail);
        const durationMs = Date.now() - started;
        deps.logger.info({ buildKey: req.buildKey, kind: req.kind, durationMs }, 'image built');
        return { ref: id, digest: id, durationMs, logBytes: result.logBytes };
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    },

    async exists(ref: ImageRef): Promise<boolean> {
      if (!IMAGE_ID.test(ref.digest))
        throw new BuildError('BUILD_FAILED', 'image reference is not a sha256 image ID');
      const result = await run(
        ['image', 'inspect', ref.digest],
        INSPECT_TIMEOUT_MS,
        neverAborted(),
        () => undefined,
      );
      if (result.daemonDown || result.spawnFailed || result.interrupted !== null) {
        throw new BuildError('BUILD_INFRA_ERROR', 'docker is not reachable while checking an image');
      }
      return result.exitCode === 0;
    },
  };
}

/** Maps one finished `docker build` to its error. Returns when the build succeeded. */
function assertBuildSucceeded(result: DockerRunResult, tail: string[]): void {
  if (result.interrupted === 'cancel') throw new BuildError('CANCELLED', 'build was cancelled', tail);
  if (result.interrupted === 'timeout')
    throw new BuildError('BUILD_TIMEOUT', 'build exceeded its time limit', tail);
  if (result.spawnFailed) throw new BuildError('BUILD_INFRA_ERROR', 'the docker binary could not be started');
  if (result.daemonDown)
    throw new BuildError('BUILD_INFRA_ERROR', 'the docker daemon is not reachable', tail);
  if (result.exitCode !== 0) {
    throw new BuildError('BUILD_FAILED', `docker build exited with code ${String(result.exitCode)}`, tail);
  }
}

/**
 * Resolves the context and the Dockerfile with realpath and checks both are inside `root`. The comparison
 * uses a path separator, so `/a/snap-evil` is not inside `/a/snap`. The resolved paths go into argv.
 */
export async function resolveInside(
  root: string,
  contextDir: string,
  dockerfile: string,
): Promise<{ context: string; dockerfile: string }> {
  if (isAbsolute(dockerfile)) throw new BuildError('BUILD_FAILED', 'build context outside snapshot');
  let realRoot: string;
  let realContext: string;
  let realFile: string;
  try {
    realRoot = await realpath(root);
    realContext = await realpath(contextDir);
    realFile = await realpath(join(contextDir, dockerfile));
  } catch {
    throw new BuildError('BUILD_FAILED', 'build context not found');
  }
  if (!isInside(realRoot, realContext) || !isInside(realRoot, realFile)) {
    throw new BuildError('BUILD_FAILED', 'build context outside snapshot');
  }
  return { context: realContext, dockerfile: realFile };
}

function isInside(root: string, path: string): boolean {
  return path === root || path.startsWith(root + sep);
}

async function makeScratch(dataDir: string): Promise<string> {
  const work = join(dataDir, 'work');
  await mkdir(work, { recursive: true, mode: 0o700 });
  return mkdtemp(join(work, 'build-'));
}
