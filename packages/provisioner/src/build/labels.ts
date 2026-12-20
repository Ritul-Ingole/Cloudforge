import { BuildError } from './types.js';

/**
 * Ownership labels for an image (BUILD_MODEL section 3). Every value is checked: a label is one `--label k=v`
 * argument, and a newline or control character in it would change how the value is read back.
 *
 * @see docs/specs/BUILD_MODEL.md#3-local-executor-local_docker
 */
export function imageLabels(i: {
  organizationId: string;
  environmentId: string;
  component: string;
  buildKey: string;
  commitSha: string;
}): Record<string, string> {
  return checkLabels({
    'cloudforge.managed': 'true',
    'cloudforge.org': i.organizationId,
    'cloudforge.env': i.environmentId,
    'cloudforge.component': i.component,
    'cloudforge.build-key': i.buildKey,
    'cloudforge.commit': i.commitSha,
  });
}

const KEY = /^[a-z][a-z0-9.-]{0,62}$/;
const MAX_VALUE_CHARS = 1024;
/** Control characters: C0 (including NUL, CR and LF) and DEL. */
const hasControl = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

/** Returns the labels unchanged when every key and value is safe; otherwise throws BUILD_FAILED. */
export function checkLabels(labels: Record<string, string>): Record<string, string> {
  for (const [key, value] of Object.entries(labels)) {
    if (!KEY.test(key)) throw new BuildError('BUILD_FAILED', 'label key is not allowed');
    if (value.length > MAX_VALUE_CHARS || hasControl(value)) {
      throw new BuildError('BUILD_FAILED', `label ${key} has a value that is not allowed`);
    }
  }
  return labels;
}
