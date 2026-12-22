'use client';
import Avatar3D from './Avatar3D';
import EnergyOrb from './fx/EnergyOrb';
import { useEffect, useState } from 'react';
import { ArrowRight, Github } from 'lucide-react';
import { api } from '@/lib/api';
import { cx } from '@/lib/format';
import { frontend } from '@/lib/version';

type Health = { bridge: boolean; whatsapp: boolean };

export default function Login({ onIn }: { onIn: (user: string) => void }) {
  const [opts, setOpts] = useState<{ github?: boolean; token?: boolean } | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [token, setToken] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch('/api/auth-options').then(r => r.json()).catch(() => ({ token: true })).then(setOpts);
    // public liveness endpoint (health and release identity); it answers 503 with the same body when something is down
    fetch('/healthz').then(r => r.json()).then(h => { if (typeof h?.bridge === 'boolean') setHealth(h); }).catch(() => {});
    const e = new URLSearchParams(location.search).get('error');
    if (e) setErr(e);
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(''); setBusy(true);
    try { await api('/api/login', { method: 'POST', body: { token } }); setToken(''); onIn('token'); }
    catch (x: any) { setErr(x.message); }
    finally { setBusy(false); }
  };

  const status = (up: boolean, yes: string, no: string) =>
    <span className={cx('login-chip', !up && 'down')}><i aria-hidden="true" />{up ? yes : no}</span>;

  return (
    <div className="login">
      <EnergyOrb />
      <header className="login-top">
        <div className="login-brand"><Avatar3D size={32} /> DnyanAdmin</div>
        {health && (
          <div className="login-status" role="status">
            {status(health.bridge, 'Bridge online', 'Bridge down')}
            {status(health.whatsapp, 'WhatsApp linked', 'WhatsApp down')}
          </div>
        )}
      </header>

      <main className="login-main">
        <form className="login-card" onSubmit={submit}>
          <div className="login-avatar"><Avatar3D size={72} tilt /></div>
          <p className="login-kicker">Admin console</p>
          <h1>Every prompt, on one board.</h1>
          <p className="login-lead">Watch your agents, stop a run, and manage access, projects and config.</p>

          {opts?.github && <a className="login-github" href="/auth/github"><Github size={18} />Continue with GitHub</a>}
          {opts?.token && (
            <>
              {opts.github && <p className="login-or"><span>or use the admin token</span></p>}
              <div className="login-token">
                <input type="password" aria-label="Admin token" autoComplete="current-password" placeholder="Paste admin token" required autoFocus={!opts.github}
                  value={token} onChange={e => setToken(e.target.value)} />
                <button className="btn" type="submit" disabled={busy}>Sign in <ArrowRight size={15} /></button>
              </div>
              <p className="login-hint">On the server: <code>./start token</code></p>
            </>
          )}
          {opts && !opts.github && !opts.token && <p className="login-hint">GitHub login isn&apos;t set up yet. Use the SSH tunnel and the admin token.</p>}
          {err && <p className="login-error" role="alert">{err}</p>}
        </form>
        <p className="login-note">Only allow-listed GitHub accounts can open this console.</p>
      </main>

      <footer className="login-foot"><span>DnyanAI v{frontend.version} · WhatsApp → T3 Code</span><span>Post-quantum TLS · X25519MLKEM768</span></footer>
    </div>
  );
}
