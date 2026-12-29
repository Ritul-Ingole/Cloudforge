import { symlink, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { StartBuildCommand } from '@aws-sdk/client-codebuild';
import { describe, expect, it, beforeEach } from 'vitest';
import { resetAllMocks, stubSts, ctxOf, tempDataDir } from './adapter-harness.js';
import { codebuild, s3 } from './adapter-harness.js';
import { adapterFor, makeFixture, okRun, prepareInput, stubBuilds, type Fixture } from './reopen-helpers.js';

/**
 * CF-084 reopen items 3 and 6.
 * 3. The Postgres build passes DOCKERFILE relative to the uploaded context, not an absolute local path.
 * 6. A build context that escapes its snapshot (symlink or absolute Dockerfile) is refused before S3 sees it.
 */

let fx: Fixture;
beforeEach(async () => {
  resetAllMocks();
  stubSts();
  stubBuilds();
  fx = await makeFixture();
});

type StartInput = {
  environmentVariablesOverride?:
    readonly { name?: string | undefined; value?: string | undefined }[] | undefined;
};
function dockerfileOf(input: StartInput | undefined): string | undefined {
  return input?.environmentVariablesOverride?.find((v) => v.name === 'DOCKERFILE')?.value;
}

describe('CF-084 reopen 3: DOCKERFILE is relative to the uploaded context', () => {
  it('the Postgres build passes Dockerfile, not an absolute local path', async () => {
    const adapter = adapterFor(fx, { run: okRun() });
    await adapter.prepare(prepareInput(fx), ctxOf(fx.dataDir)).catch(() => undefined);
    const dbBuild = codebuild
      .commandCalls(StartBuildCommand)
      .find((c) =>
        c.args[0].input.environmentVariablesOverride?.some(
          (v) => v.name === 'IMAGE_TAG' && v.value === 'buildkey-db-0000',
        ),
      );
    expect(dbBuild, 'a Postgres build was started').toBeDefined();
    expect(dockerfileOf(dbBuild?.args[0].input)).toBe('Dockerfile');
  });

  it('a container build passes its spec Dockerfile relative to the context', async () => {
    const adapter = adapterFor(fx, { run: okRun() });
    await adapter.prepare(prepareInput(fx), ctxOf(fx.dataDir)).catch(() => undefined);
    const webBuild = codebuild
      .commandCalls(StartBuildCommand)
      .find((c) =>
        c.args[0].input.environmentVariablesOverride?.some(
          (v) => v.name === 'IMAGE_TAG' && v.value === 'buildkey-web-000',
        ),
      );
    expect(dockerfileOf(webBuild?.args[0].input)).toBe('Dockerfile');
  });
});

describe('CF-084 reopen 6: the build context must stay inside its snapshot', () => {
  it('a symlink in the context that points outside the snapshot is refused before any S3 upload', async () => {
    const outside = await tempDataDir();
    await writeFile(path.join(outside, 'secret.txt'), 'outside');
    const snap = path.join(fx.root, 'escape-snap');
    await mkdir(snap, { recursive: true });
    await writeFile(path.join(snap, 'Dockerfile'), 'FROM scratch\n');
    await symlink(outside, path.join(snap, 'linked'));
    const specs = [
      {
        ...(fx.specs[0] as (typeof fx.specs)[number]),
        component: 'web',
        buildKey: 'buildkey-esc-0001',
        snapshotDir: snap,
        context: 'linked',
        dockerfile: 'secret.txt',
      },
    ] as never;
    const adapter = adapterFor(fx, { run: okRun() });
    await expect(adapter.prepare(prepareInput(fx, specs), ctxOf(fx.dataDir))).rejects.toMatchObject({
      code: 'BUILD_FAILED',
    });
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  it('an absolute Dockerfile path is refused before any S3 upload', async () => {
    const specs = [
      {
        ...(fx.specs[0] as (typeof fx.specs)[number]),
        component: 'web',
        buildKey: 'buildkey-abs-0001',
        dockerfile: '/etc/hosts',
      },
    ] as never;
    const adapter = adapterFor(fx, { run: okRun() });
    await expect(adapter.prepare(prepareInput(fx, specs), ctxOf(fx.dataDir))).rejects.toMatchObject({
      code: 'BUILD_FAILED',
    });
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(0);
  });
});
