import { AppError } from './errors.js';

/** Result of {@link topoSortWithCycle}. A cycle starts at its smallest name and ends with it again. */
export type TopoResult = { ok: true; order: string[] } | { ok: false; cycle: string[] };

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Sorted list used as a min-priority queue keyed by name. */
function insertSorted(list: string[], name: string): void {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (compareNames(list[mid] ?? '', name) < 0) lo = mid + 1;
    else hi = mid;
  }
  list.splice(lo, 0, name);
}

/**
 * Deterministic topological sort, dependencies first. `deps.get(n)` is the set of names `n`
 * depends on; names missing from the map have no dependencies. Ties are broken by name. When the
 * graph has a cycle, returns it rotated so its smallest name is first and repeated at the end
 * (for example `[a, b, c, a]`). An edge to a name not in `names` is a programming error and
 * throws `AppError('INTERNAL')`.
 *
 * @see docs/specs/COMPILER.md#4-stage-3-resolve-and-order
 */
export function topoSortWithCycle(
  names: readonly string[],
  deps: ReadonlyMap<string, ReadonlySet<string>>,
): TopoResult {
  const known = new Set(names);
  const remaining = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const n of known) {
    const set = deps.get(n) ?? new Set<string>();
    for (const d of set) {
      if (!known.has(d)) {
        throw new AppError('INTERNAL', `topoSortWithCycle: "${n}" depends on unknown name "${d}"`);
      }
      const list = dependents.get(d) ?? [];
      list.push(n);
      dependents.set(d, list);
    }
    remaining.set(n, set.size);
  }
  for (const list of dependents.values()) list.sort(compareNames);

  const ready: string[] = [];
  for (const n of [...known].sort(compareNames)) {
    if (remaining.get(n) === 0) ready.push(n);
  }
  const order: string[] = [];
  while (ready.length > 0) {
    const n = ready.shift() as string;
    order.push(n);
    for (const m of dependents.get(n) ?? []) {
      const left = (remaining.get(m) ?? 0) - 1;
      remaining.set(m, left);
      if (left === 0) insertSorted(ready, m);
    }
  }
  if (order.length === known.size) return { ok: true, order };

  const placed = new Set(order);
  const rest = [...known].filter((n) => !placed.has(n)).sort(compareNames);
  const restSet = new Set(rest);
  const stack: string[] = [];
  const onStack = new Set<string>();
  const dfs = (n: string): string[] | undefined => {
    stack.push(n);
    onStack.add(n);
    const next = [...(deps.get(n) ?? [])].filter((d) => restSet.has(d)).sort(compareNames);
    for (const d of next) {
      if (onStack.has(d)) return stack.slice(stack.indexOf(d));
      const found = dfs(d);
      if (found) return found;
    }
    stack.pop();
    onStack.delete(n);
    return undefined;
  };
  const found = dfs(rest[0] as string) ?? [];
  let smallest = 0;
  for (let i = 1; i < found.length; i++) {
    if (compareNames(found[i] as string, found[smallest] as string) < 0) smallest = i;
  }
  const cycle = [...found.slice(smallest), ...found.slice(0, smallest)];
  cycle.push(cycle[0] as string);
  return { ok: false, cycle };
}
