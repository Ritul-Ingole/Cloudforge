import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Vitest does not load CSS, so the stylesheet is read as text.
const css = readFileSync(join(import.meta.dirname, '../src/styles/globals.css'), 'utf8');

// FRONTEND.md section 2 (light, dark).
const TOKENS: Record<string, [string, string]> = {
  bg: ['#f8fafc', '#0b1020'],
  surface: ['#ffffff', '#111827'],
  'surface-2': ['#f1f5f9', '#1f2937'],
  border: ['#e2e8f0', '#334155'],
  text: ['#0f172a', '#e5e7eb'],
  'text-muted': ['#475569', '#9ca3af'],
  accent: ['#4f46e5', '#818cf8'],
  success: ['#047857', '#34d399'],
  warning: ['#b45309', '#fbbf24'],
  danger: ['#be123c', '#fb7185'],
  info: ['#0369a1', '#38bdf8'],
};

const [themeBlock = '', darkBlock = ''] = css.split(/\n\.dark \{/);

function valueIn(block: string, token: string): string | null {
  return new RegExp(`--color-${token}:\\s*([^;]+);`).exec(block)?.[1]?.trim() ?? null;
}

describe('design tokens (AC-2)', () => {
  it.each(Object.entries(TOKENS))('--color-%s is %s in light and dark', (token, [light, dark]) => {
    expect(valueIn(themeBlock, token)).toBe(light);
    expect(valueIn(darkBlock.split('}')[0] ?? '', token)).toBe(dark);
  });

  it('defines the fonts, sizes, spacing, radius and focus ring from the spec', () => {
    expect(css).toContain(
      "--font-sans: ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;",
    );
    expect(css).toContain('--font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;');
    for (const size of ['12px', '13px', '14px', '16px', '20px', '24px']) expect(css).toContain(`: ${size};`);
    expect(css).toContain('--spacing: 4px;');
    expect(css).toContain('--radius-md: 6px;');
    expect(css).toMatch(
      /:focus-visible\s*\{\s*outline: 2px solid var\(--color-accent\);\s*outline-offset: 2px;/,
    );
  });

  it('switches themes with the dark class and respects reduced motion', () => {
    expect(css).toContain('@custom-variant dark (&:where(.dark, .dark *));');
    expect(css).toContain('prefers-reduced-motion: reduce');
  });

  it('colours the React Flow attribution with the theme tokens, not the library defaults (E2E-10, AC-2)', () => {
    const rule = (selector: string) =>
      new RegExp(`${selector.replace(/[.]/g, '\\.')}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? '';
    const attribution = rule('.react-flow .react-flow__attribution');
    expect(attribution).toContain('background: var(--color-surface);');
    expect(attribution).toContain('color: var(--color-text-muted);');
    const link = rule('.react-flow .react-flow__attribution a');
    expect(link).toContain('color: var(--color-text-muted);');
    expect(rule('.react-flow')).toContain('--xy-attribution-background-color: var(--color-surface);');
    // The library's own link colour (#999) must not be what the page uses.
    expect(css).not.toMatch(/react-flow__attribution a\s*\{[^}]*#999/);
  });
});
