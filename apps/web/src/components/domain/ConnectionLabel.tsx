import { FIXTURE_CONNECTION_LABEL } from '@cloudforge/contracts';
import { FolderGit2, Link2 } from 'lucide-react';
import { Badge } from '../ui/badge';

/**
 * The connection of a repository as the API states it (`connectionLabel`), never recomputed here. A fixture
 * repository always reads "Local fixture — not connected to GitHub".
 */
export function ConnectionLabel({ label }: { label: string }) {
  const fixture = label === FIXTURE_CONNECTION_LABEL;
  const Icon = fixture ? FolderGit2 : Link2;
  return (
    <Badge variant={fixture ? 'warning' : 'neutral'}>
      <Icon aria-hidden="true" className="size-3" />
      {label}
    </Badge>
  );
}
