import AxeBuilder from '@axe-core/playwright';
import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';

/** Runs axe with the WCAG 2 A and AA rules and fails on serious or critical violations, naming each one. */
export async function expectNoSeriousViolations(page: Page, label: string): Promise<number> {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  const serious = result.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  const summary = serious.map(
    (v) =>
      `${v.id} (${String(v.impact)}): ${v.help} — ${v.nodes
        .map((n) => n.target.join(' '))
        .slice(0, 5)
        .join(' | ')}`,
  );
  expect(summary, `${label}: serious or critical axe violations`).toEqual([]);
  return result.violations.length;
}
