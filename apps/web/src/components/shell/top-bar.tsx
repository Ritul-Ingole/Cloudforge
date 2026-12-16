'use client';

import { Menu } from 'lucide-react';
import { useState } from 'react';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogTrigger } from '../ui/dialog';
import { Breadcrumb } from './breadcrumb';
import { OrgSwitcher } from './org-switcher';
import { RealtimeIndicator } from './realtime-indicator';
import { NavList } from './sidebar';
import { ThemeToggle } from './theme-toggle';
import { UserMenu } from './user-menu';

/** Org switcher, breadcrumb, realtime indicator, theme toggle and user menu; on small screens also the menu button. */
export function TopBar() {
  const [drawerOpen, setDrawerOpen] = useState(false);
  return (
    <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border bg-surface px-3">
      <Dialog open={drawerOpen} onOpenChange={setDrawerOpen}>
        <DialogTrigger asChild>
          <Button variant="ghost" size="icon" className="md:hidden" aria-label="Open navigation menu">
            <Menu aria-hidden="true" className="size-4" />
          </Button>
        </DialogTrigger>
        <DialogContent side="left" title="Menu" description="Navigation for this organization">
          <div className="mt-3">
            <NavList
              label="Primary (menu)"
              onNavigate={() => {
                setDrawerOpen(false);
              }}
            />
          </div>
        </DialogContent>
      </Dialog>
      <OrgSwitcher />
      <Breadcrumb />
      <div className="ml-auto flex items-center gap-2">
        <RealtimeIndicator />
        <ThemeToggle />
        <UserMenu />
      </div>
    </header>
  );
}
