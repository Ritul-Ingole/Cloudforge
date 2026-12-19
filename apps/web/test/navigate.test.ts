import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { navigateToExternal } from '../src/lib/navigate';

const assign = vi.fn<(url: string) => void>();
const original = window.location;

beforeEach(() => {
  assign.mockReset();
  Object.defineProperty(window, 'location', { configurable: true, value: { assign } });
});
afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, value: original });
});

describe('navigateToExternal', () => {
  it('follows an https URL', () => {
    expect(navigateToExternal('https://github.com/apps/x/installations/new')).toBe(true);
    expect(assign).toHaveBeenCalledWith('https://github.com/apps/x/installations/new');
  });

  it.each([
    'javascript:alert(1)',
    'http://github.com/apps/x',
    'data:text/html,<script>1</script>',
    '/relative/path',
    '//github.com/apps/x',
    'not a url',
    '',
    'ftp://github.com/x',
  ])('refuses %s', (url) => {
    expect(navigateToExternal(url)).toBe(false);
    expect(assign).not.toHaveBeenCalled();
  });
});
