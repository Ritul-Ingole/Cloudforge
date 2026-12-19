import { compareUtf8 } from '../../stages/resolve.js';

/** At most five names in code-point order, then "and N more". Names are addresses or types, never values. */
export function nameList(names: readonly string[]): string {
  const sorted = [...new Set(names)].sort(compareUtf8);
  const shown = sorted.slice(0, 5).join(', ');
  return sorted.length > 5 ? `${shown} and ${String(sorted.length - 5)} more` : shown;
}
