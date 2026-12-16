import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { Providers } from '../components/shell/providers';
import { SkipLink } from '../components/shell/skip-link';
import '../styles/globals.css';

export const metadata: Metadata = {
  title: { default: 'CloudForge', template: '%s · CloudForge' },
  description: 'Policy-aware cloud environment compiler',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body>
        <SkipLink />
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
