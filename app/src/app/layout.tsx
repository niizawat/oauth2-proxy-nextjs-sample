import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'OAuth2 Proxy Test App',
  description: 'Displays claims forwarded by OAuth2 Proxy',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="ja">
      <body>{children}</body>
    </html>
  );
}
