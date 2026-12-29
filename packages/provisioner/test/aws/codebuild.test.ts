import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  BatchGetBuildsCommand,
  CodeBuildClient,
  StartBuildCommand,
  StopBuildCommand,
} from '@aws-sdk/client-codebuild';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { describe, expect, it, vi } from 'vitest';
import { BUILDSPEC, buildImage, packContext } from '../../src/aws/codebuild-executor.js';
import { codebuild, resetAllMocks, s3 } from './adapter-harness.js';

const DIGEST = `sha256:${'e'.repeat(64)}`;
const ECR = '123456789012.dkr.ecr.ap-south-1.amazonaws.com/cloudforge-env';

async function context(): Promise<string> {
  const dir = path.join(await mkdtemp(path.join(tmpdir(), 'cf-ctx-')), 'src');
  await mkdir(path.join(dir, 'sub'), { recursive: true });
  await writeFile(path.join(dir, 'Dockerfile'), 'FROM scratch\n');
  await writeFile(path.join(dir, 'sub', 'a.txt'), 'hello\n');
  return dir;
}

function input(dir: string, over: Partial<Parameters<typeof buildImage>[0]> = {}) {
  return {
    codebuild: createCodeBuild(),
    s3: new S3Client({}),
    project: 'cloudforge-builder',
    bucket: 'cloudforge-artifacts-123456789012-aps1',
    organizationId: '0193f6a2-0000-7000-8000-000000000001',
    buildKey: 'a1b2c3d4e5f60718aabbccdd',
    ecrUri: ECR,
    dockerfile: 'Dockerfile',
    snapshotRoot: dir,
    contextDir: dir,
    signal: new AbortController().signal,
    log: () => undefined,
    sleep: () => Promise.resolve(),
    pollMs: 0,
    ...over,
  };
}
function createCodeBuild(): CodeBuildClient {
  return new CodeBuildClient({});
}

describe('CodeBuild executor (BUILD_MODEL section 4)', () => {
  it('packs the context deterministically: the same files give the same bytes', async () => {
    const dir = await context();
    const first = await packContext(dir);
    const second = await packContext(dir);
    expect(first.equals(second)).toBe(true);
    expect(first.length).toBeGreaterThan(0);
  });

  it('the buildspec exports IMAGE_DIGEST and is CloudForge-owned text', () => {
    expect(BUILDSPEC).toContain('exported-variables: [IMAGE_DIGEST]');
    expect(BUILDSPEC).toContain('export IMAGE_DIGEST=');
  });

  it('starts the build with overrides and returns the exported digest as a repository digest reference', async () => {
    resetAllMocks();
    s3.on(PutObjectCommand).resolves({});
    codebuild.on(StartBuildCommand).resolves({ build: { id: 'b-1' } });
    codebuild.on(BatchGetBuildsCommand).resolves({
      builds: [
        { buildStatus: 'SUCCEEDED', exportedEnvironmentVariables: [{ name: 'IMAGE_DIGEST', value: DIGEST }] },
      ],
    });
    const dir = await context();
    const ref = await buildImage(input(dir));
    expect(ref).toBe(`${ECR}@${DIGEST}`);
    const start = codebuild.commandCalls(StartBuildCommand)[0]?.args[0].input;
    expect(start?.sourceTypeOverride).toBe('S3');
    expect(start?.timeoutInMinutesOverride).toBe(15);
    expect(start?.environmentVariablesOverride?.map((v) => v.name)).toEqual([
      'IMAGE_TAG',
      'ECR_URI',
      'DOCKERFILE',
    ]);
  });

  it('polls until the build finishes', async () => {
    resetAllMocks();
    codebuild.on(StartBuildCommand).resolves({ build: { id: 'b-2' } });
    codebuild
      .on(BatchGetBuildsCommand)
      .resolvesOnce({ builds: [{ buildStatus: 'IN_PROGRESS' }] })
      .resolves({
        builds: [
          {
            buildStatus: 'SUCCEEDED',
            exportedEnvironmentVariables: [{ name: 'IMAGE_DIGEST', value: DIGEST }],
          },
        ],
      });
    const sleep = vi.fn(() => Promise.resolve());
    await buildImage(input(await context(), { sleep }));
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('a failed build is BUILD_FAILED', async () => {
    resetAllMocks();
    codebuild.on(StartBuildCommand).resolves({ build: { id: 'b-3' } });
    codebuild.on(BatchGetBuildsCommand).resolves({ builds: [{ buildStatus: 'FAILED' }] });
    await expect(buildImage(input(await context()))).rejects.toMatchObject({ code: 'BUILD_FAILED' });
  });

  it('a timed-out build is BUILD_TIMEOUT', async () => {
    resetAllMocks();
    codebuild.on(StartBuildCommand).resolves({ build: { id: 'b-4' } });
    codebuild.on(BatchGetBuildsCommand).resolves({ builds: [{ buildStatus: 'TIMED_OUT' }] });
    await expect(buildImage(input(await context()))).rejects.toMatchObject({ code: 'BUILD_TIMEOUT' });
  });

  it('cancellation stops the build and fails with BUILD_FAILED', async () => {
    resetAllMocks();
    codebuild.on(StartBuildCommand).resolves({ build: { id: 'b-5' } });
    codebuild.on(StopBuildCommand).resolves({});
    const controller = new AbortController();
    controller.abort();
    await expect(buildImage(input(await context(), { signal: controller.signal }))).rejects.toMatchObject({
      code: 'BUILD_FAILED',
    });
    expect(codebuild.commandCalls(StopBuildCommand)).toHaveLength(1);
  });

  it('a throttled StartBuild is BUILD_INFRA_ERROR', async () => {
    resetAllMocks();
    codebuild
      .on(StartBuildCommand)
      .rejects(Object.assign(new Error('slow down'), { name: 'ThrottlingException' }));
    await expect(buildImage(input(await context()))).rejects.toMatchObject({ code: 'BUILD_INFRA_ERROR' });
  });

  it('a build with no valid digest is BUILD_FAILED, never a guessed image', async () => {
    resetAllMocks();
    codebuild.on(StartBuildCommand).resolves({ build: { id: 'b-6' } });
    codebuild
      .on(BatchGetBuildsCommand)
      .resolves({ builds: [{ buildStatus: 'SUCCEEDED', exportedEnvironmentVariables: [] }] });
    await expect(buildImage(input(await context()))).rejects.toMatchObject({ code: 'BUILD_FAILED' });
  });
});
