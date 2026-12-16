import Link from 'next/link';
import { buttonVariants } from '../components/ui/button';
import { EmptyState } from '../components/ui/empty-state';

export default function NotFound() {
  return (
    <main id="main-content" tabIndex={-1}>
      <EmptyState
        title="Page not found"
        description="The page does not exist, or you are not a member of that organization."
        action={
          <Link href="/" className={buttonVariants({ variant: 'secondary' })}>
            Go to the start page
          </Link>
        }
      />
    </main>
  );
}
