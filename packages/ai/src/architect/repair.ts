import type { Issue } from '@cloudforge/contracts';

/**
 * The repair round of AI.md section 4.5. The message lists CloudForge-written issues only (path, code, message).
 */
export function repairMessage(issues: Issue[]): string {
  const list = issues.map((i) => ({ path: i.path ?? '', code: i.code, message: i.message }));
  return `The previous output failed validation: ${JSON.stringify(list)}. Call submit_environment_proposal again with a corrected output. Do not change rules.`;
}

/** The previous tool input as JSON text, for the assistant message of the repair round. `undefined` reads as `null`. */
export function previousOutputText(output: unknown): string {
  return output === undefined ? 'null' : JSON.stringify(output);
}
