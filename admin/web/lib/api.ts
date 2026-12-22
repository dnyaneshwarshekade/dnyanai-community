// All calls carry the CSRF header server.js requires; a 401 flips the app back to the sign-in screen.
let onUnauthorized: () => void = () => {};
export const setUnauthorizedHandler = (fn: () => void) => { onUnauthorized = fn; };

export async function api<T = any>(path: string, opts: { method?: string; body?: any; raw?: boolean; signal?: AbortSignal } = {}): Promise<T> {
  const { method = 'GET', body, raw } = opts;
  const headers: Record<string, string> = { 'x-dnyanadmin': '1', 'x-wa-admin': '1' };
  if (body !== undefined && !raw) headers['content-type'] = 'application/json';
  const r = await fetch(path, {
    method, headers, signal: opts.signal, credentials: 'same-origin',
    body: raw ? body : body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401 && path !== '/api/login') { onUnauthorized(); throw new Error('Please sign in'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j as T;
}
