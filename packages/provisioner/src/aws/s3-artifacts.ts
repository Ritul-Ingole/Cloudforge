import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import type { S3Client } from '@aws-sdk/client-s3';
import { AdapterError } from '../types.js';
import { sha256Hex } from './sidecar.js';

/** Plan and build-source objects in the artifacts bucket (SSE-S3). Every download is checked against a digest. */

export async function putArtifact(input: {
  s3: S3Client;
  bucket: string;
  key: string;
  body: Buffer;
}): Promise<string> {
  await input.s3.send(
    new PutObjectCommand({
      Bucket: input.bucket,
      Key: input.key,
      Body: input.body,
      ServerSideEncryption: 'AES256',
    }),
  );
  return sha256Hex(input.body);
}

/** Downloads the object and refuses it unless its SHA-256 equals `expectedSha256`. */
export async function getVerifiedArtifact(input: {
  s3: S3Client;
  bucket: string;
  key: string;
  expectedSha256: string;
}): Promise<Buffer> {
  const out = await input.s3.send(new GetObjectCommand({ Bucket: input.bucket, Key: input.key }));
  if (out.Body === undefined)
    throw new AdapterError('TF_PLAN_STALE', 'The saved plan object is missing. Prepare the plan again.');
  const body = Buffer.from(await out.Body.transformToByteArray());
  if (sha256Hex(body) !== input.expectedSha256) {
    throw new AdapterError(
      'APPROVAL_INVALID_AT_EXECUTION',
      'The saved plan in S3 does not match its recorded digest. Prepare and approve the plan again.',
    );
  }
  return body;
}
