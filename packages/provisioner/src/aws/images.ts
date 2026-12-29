/**
 * ECR image references for the AWS generator. A container runs only from `<repository>@sha256:<64 hex>`, so
 * the tag never decides what runs.
 *
 * @see docs/specs/MODULE_CATALOG.md#23-aws-infraaws-provider-hashicorpaws--60
 */

const DIGEST_SUFFIX = /@sha256:[0-9a-f]{64}$/;

export class ImageRefError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImageRefError';
  }
}

/** Returns `ref` when it is `repositoryUri@sha256:<64 hex>` for the given repository. Throws otherwise. */
export function assertEcrDigestRef(ref: string, repositoryUri: string): string {
  if (!DIGEST_SUFFIX.test(ref)) throw new ImageRefError('image reference must end in @sha256:<64 hex>');
  if (!ref.startsWith(`${repositoryUri}@`)) {
    throw new ImageRefError('image reference is not in the configured ECR repository');
  }
  return ref;
}
