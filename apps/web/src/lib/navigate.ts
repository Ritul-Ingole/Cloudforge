/**
 * Leaves the app for an external page. Only an `https:` URL is followed: an install link that is anything else
 * (a `javascript:` URL, a relative path, plain `http:`) is refused and the function returns false.
 */
export function navigateToExternal(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  window.location.assign(parsed.toString());
  return true;
}
