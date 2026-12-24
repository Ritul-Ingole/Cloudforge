import { sha256Hex } from '@cloudforge/core';

/** Trims, collapses every run of whitespace to one space and lower-cases. */
function normalize(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * The key of a canned mock response: `sha256Hex(feature + "\n" + normalize(userContent))`. Two requests that differ
 * only in case or whitespace share a key.
 *
 * @see docs/specs/AI.md#2-provider-interface
 */
export function computeCaseKey(feature: 'architect' | 'diagnostics', userContent: string): string {
  return sha256Hex(`${feature}\n${normalize(userContent)}`);
}
