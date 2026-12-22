import { readFileSync } from 'node:fs';
const readRoot = name => readFileSync(new URL('../../' + name, import.meta.url), 'utf8').trim();
const version = readRoot('VERSION');
const stamp = process.env.DNYAN_BUILD || JSON.stringify({version,commit:'dev',dirty:false});
if (JSON.parse(stamp).version !== version) throw new Error('Build stamp and VERSION differ');
/** Static export: `next build` writes plain files to ./out, which admin/server.js serves.
 *  No Node server for the UI — auth, API and CSP stay in server.js. */
const nextConfig = {
  output: 'export',
  env: { NEXT_PUBLIC_BUILD: stamp, NEXT_PUBLIC_NOTES: readRoot('CHANGELOG.md') },
  images: { unoptimized: true },
  poweredByHeader: false,
  reactStrictMode: true,
  devIndicators: false,
};
// `next dev` on :3000 → forward API/auth calls to the running admin server (export builds can't have rewrites)
if (process.env.NODE_ENV === 'development') {
  nextConfig.rewrites = async () => [
    { source: '/api/:p*', destination: 'http://127.0.0.1:8790/api/:p*' },
    { source: '/auth/:p*', destination: 'http://127.0.0.1:8790/auth/:p*' },
  ];
}
export default nextConfig;
