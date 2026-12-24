import Link from 'next/link';

const CHIP =
  'inline-flex items-center rounded-md border border-border bg-surface-2 px-1.5 py-0.5 font-mono text-xs';

/**
 * One evidence reference of an AI assumption: an evidence ID such as "E3", or "user" when the user stated it.
 * With an `href` the chip links to that row of the analysis evidence list (`#evidence-E3`). Without one, or for
 * "user", it is plain text.
 */
export function EvidenceChip({ id, href }: { id: string; href: string | null }) {
  if (href === null || id === 'user') return <span className={CHIP}>{id}</span>;
  return (
    <Link className={`${CHIP} underline`} href={href} aria-label={`Evidence ${id}`}>
      {id}
    </Link>
  );
}
