import { Skeleton } from '../components/ui/skeleton';

export default function Loading() {
  return (
    <main
      id="main-content"
      tabIndex={-1}
      aria-busy="true"
      className="mx-auto flex max-w-3xl flex-col gap-3 p-6"
    >
      <span className="sr-only">Loading…</span>
      <Skeleton className="h-8 w-48" />
      <Skeleton className="h-24 w-full" />
    </main>
  );
}
