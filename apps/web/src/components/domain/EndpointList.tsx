'use client';

import type { Endpoint } from '@cloudforge/contracts';

/** A URL the browser may open: http or https only, so a bad value from the API is shown as text, never linked. */
export function isSafeHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/** The reachable URLs of an environment. External links open in a new tab with `rel="noopener noreferrer"`. */
export function EndpointList({ endpoints }: { endpoints: Endpoint[] }) {
  if (endpoints.length === 0) return <p className="text-text-muted">No endpoints are published yet.</p>;
  return (
    <ul className="flex flex-col gap-1">
      {endpoints.map((e) => (
        <li key={`${e.component}-${e.url}`}>
          <span className="font-medium">{e.component}</span>{' '}
          {isSafeHttpUrl(e.url) ? (
            <a className="break-all underline" href={e.url} target="_blank" rel="noopener noreferrer">
              {e.url} <span className="sr-only">(opens in a new tab)</span>
            </a>
          ) : (
            <span className="break-all font-mono text-sm">{e.url}</span>
          )}
        </li>
      ))}
    </ul>
  );
}
