import type { Metadata, Viewport } from 'next';
import '@fontsource-variable/open-sans';
import './globals.css';

export const metadata: Metadata = {
  title: 'DnyanAdmin',
  description: 'DnyanAdmin · DnyanAI Bridge operations dashboard',
  icons: { icon: '/mark.svg' },
  robots: { index: false, follow: false },
};
export const viewport: Viewport = { width: 'device-width', initialScale: 1 };

// Apply the saved theme before first paint (server.js allows this inline script by hash).
const themeScript = `try{for(var k of ['theme','sidebar','map','map-view','follow','side','cards']){var old=localStorage.getItem('wa-admin-'+k);if(old!==null&&localStorage.getItem('dnyanadmin-'+k)===null)localStorage.setItem('dnyanadmin-'+k,old)}var t=localStorage.getItem('dnyanadmin-theme');if(t==='light'||t==='dark')document.documentElement.dataset.theme=t}catch(e){}`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head><script dangerouslySetInnerHTML={{ __html: themeScript }} /></head>
      <body>{children}</body>
    </html>
  );
}
