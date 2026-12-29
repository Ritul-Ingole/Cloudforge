import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { BatchGetBuildsCommand, StartBuildCommand, StopBuildCommand } from '@aws-sdk/client-codebuild';
import type { CodeBuildClient } from '@aws-sdk/client-codebuild';
import type { S3Client } from '@aws-sdk/client-s3';
import * as tar from 'tar';
import { AdapterError } from '../types.js';
import { putArtifact } from './s3-artifacts.js';
import { resolveInside } from '../build/local-docker.js';
import { relative } from 'node:path';

/**
 * AWS image builds (BUILD_MODEL section 4). The build context is packed into a deterministic `tar.gz` (sorted
 * entries, mtime 0, no owner names), uploaded to S3, and built by CodeBuild with an inline buildspec that CloudForge
 * owns. The image is referenced by the digest that the build exports.
 */

export const BUILD_TIMEOUT_MINUTES = 15;
export const BUILD_POLL_MS = 10_000;

/** CloudForge's buildspec. It is never read from the repository. */
export const BUILDSPEC = `version: 0.2
env:
  exported-variables: [IMAGE_DIGEST]
phases:
  pre_build:
    commands:
      - aws ecr get-login-password --region "$AWS_REGION" | docker login --username AWS --password-stdin "\${ECR_URI%%/*}"
  build:
    commands:
      - docker build --file "$DOCKERFILE" --tag "$ECR_URI:$IMAGE_TAG" .
      - docker push "$ECR_URI:$IMAGE_TAG"
      - export IMAGE_DIGEST=$(docker inspect --format='{{index .RepoDigests 0}}' "$ECR_URI:$IMAGE_TAG" | cut -d@ -f2)
`;

const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** Sorted list of regular files under `dir`, relative to it, with `/` separators. */
async function listFiles(dir: string, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...(await listFiles(dir, rel)));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Packs `dir` into a gzip tar in a temporary file and returns its bytes. Deterministic for equal content. */
export async function packContext(dir: string): Promise<Buffer> {
  const work = await mkdtemp(join(tmpdir(), 'cf-build-'));
  const file = join(work, 'context.tar.gz');
  try {
    const entries = (await listFiles(dir)).map((f) => f.split('/').join(sep));
    await tar.c(
      { gzip: true, file, cwd: dir, portable: true, mtime: new Date(0), noDirRecurse: true },
      entries,
    );
    return await readFile(file);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export type BuildInput = {
  codebuild: CodeBuildClient;
  s3: S3Client;
  project: string;
  bucket: string;
  organizationId: string;
  buildKey: string;
  /** Repository URI without a tag or digest. */
  ecrUri: string;
  /** Dockerfile path relative to the context directory (the spec's value, or `Dockerfile` for Postgres). */
  dockerfile: string;
  /** The snapshot (or generated) directory that the context must stay inside. */
  snapshotRoot: string;
  contextDir: string;
  signal: AbortSignal;
  log(message: string): void;
  sleep(ms: number): Promise<void>;
  pollMs?: number;
};

/** Builds one image and returns its digest reference `<ecrUri>@sha256:<hex>`. */
export async function buildImage(input: BuildInput): Promise<string> {
  // Same containment rule as the local executor, checked before anything is packed or uploaded.
  const inside = await resolveInside(input.snapshotRoot, input.contextDir, input.dockerfile);
  const dockerfile = relative(inside.context, inside.dockerfile);
  const archive = await packContext(inside.context);
  const key = `build-sources/${input.organizationId}/${input.buildKey}.tar.gz`;
  try {
    await putArtifact({ s3: input.s3, bucket: input.bucket, key, body: archive });
  } catch {
    throw new AdapterError('BUILD_INFRA_ERROR', 'The build source could not be uploaded to S3.');
  }

  let buildId: string;
  try {
    const started = await input.codebuild.send(
      new StartBuildCommand({
        projectName: input.project,
        sourceTypeOverride: 'S3',
        sourceLocationOverride: `${input.bucket}/${key}`,
        buildspecOverride: BUILDSPEC,
        timeoutInMinutesOverride: BUILD_TIMEOUT_MINUTES,
        environmentVariablesOverride: [
          { name: 'IMAGE_TAG', value: input.buildKey.slice(0, 16), type: 'PLAINTEXT' },
          { name: 'ECR_URI', value: input.ecrUri, type: 'PLAINTEXT' },
          { name: 'DOCKERFILE', value: dockerfile, type: 'PLAINTEXT' },
        ],
      }),
    );
    buildId = started.build?.id ?? '';
  } catch (err) {
    throw infraError(err);
  }
  if (buildId === '') throw new AdapterError('BUILD_INFRA_ERROR', 'CodeBuild returned no build id.');
  input.log(`CodeBuild build ${buildId} started.`);

  const pollMs = input.pollMs ?? BUILD_POLL_MS;
  const deadline = Date.now() + BUILD_TIMEOUT_MINUTES * 60_000;
  for (;;) {
    if (input.signal.aborted) {
      await input.codebuild.send(new StopBuildCommand({ id: buildId }));
      throw new AdapterError('BUILD_FAILED', 'The build was cancelled.');
    }
    let build;
    try {
      const out = await input.codebuild.send(new BatchGetBuildsCommand({ ids: [buildId] }));
      build = out.builds?.[0];
    } catch (err) {
      throw infraError(err);
    }
    const status = build?.buildStatus;
    if (status === 'SUCCEEDED') {
      const digest = build?.exportedEnvironmentVariables?.find((v) => v.name === 'IMAGE_DIGEST')?.value ?? '';
      if (!DIGEST.test(digest))
        throw new AdapterError('BUILD_FAILED', 'The build did not export a valid image digest.');
      return `${input.ecrUri}@${digest}`;
    }
    if (status === 'TIMED_OUT') throw new AdapterError('BUILD_TIMEOUT', 'The build timed out.');
    if (status === 'FAILED' || status === 'STOPPED')
      throw new AdapterError('BUILD_FAILED', 'The build failed.');
    if (status === 'FAULT') throw new AdapterError('BUILD_INFRA_ERROR', 'CodeBuild reported a fault.');
    if (Date.now() > deadline) {
      await input.codebuild.send(new StopBuildCommand({ id: buildId }));
      throw new AdapterError('BUILD_TIMEOUT', 'The build did not finish in time.');
    }
    input.log(`CodeBuild build ${buildId}: ${status ?? 'unknown'}.`);
    await input.sleep(pollMs);
  }
}

const THROTTLING = new Set(['ThrottlingException', 'TooManyRequestsException', 'RequestLimitExceeded']);

function infraError(err: unknown): AdapterError {
  const name = err instanceof Error ? err.name : '';
  return new AdapterError(
    'BUILD_INFRA_ERROR',
    THROTTLING.has(name)
      ? 'CodeBuild is throttling requests. Try again later.'
      : 'CodeBuild could not be reached.',
  );
}
