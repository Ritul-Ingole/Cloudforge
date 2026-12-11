import type { DbClient } from '@cloudforge/db';

// Tables are interpolated into SQL as quoted identifiers, so only plain snake_case names are accepted.
const TABLE_NAME = /^[a-z][a-z0-9_]{0,62}$/;
const ALWAYS_CHECKED = ['domain_events', 'outbox_messages'];

async function countRows(db: DbClient, tables: string[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  for (const table of tables) {
    const rows = await db.$queryRawUnsafe<{ count: bigint }[]>(`SELECT count(*) AS count FROM "${table}"`);
    counts.set(table, Number(rows[0]?.count ?? 0));
  }
  return counts;
}

/**
 * Fails when `action` changes the row count of any listed table, or of `domain_events` or
 * `outbox_messages` (always checked). If `action` rejects, that error is passed on unchanged.
 *
 * @see docs/quality/TEST_STRATEGY.md#5-negative-side-effect-assertions
 */
export async function expectNoSideEffects(
  db: DbClient,
  tables: string[],
  action: () => Promise<unknown>,
): Promise<void> {
  const all = [...new Set([...tables, ...ALWAYS_CHECKED])];
  for (const table of all) {
    if (!TABLE_NAME.test(table)) throw new Error(`Invalid table name ${JSON.stringify(table)}`);
  }
  const before = await countRows(db, all);
  await action();
  const after = await countRows(db, all);
  const changed = all
    .filter((table) => before.get(table) !== after.get(table))
    .map((table) => `${table} (${String(before.get(table))} -> ${String(after.get(table))})`);
  if (changed.length > 0) {
    throw new Error(`Expected no side effects, but row counts changed: ${changed.join(', ')}`);
  }
}
