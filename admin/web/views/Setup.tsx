'use client';
import { FormEvent, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { Panel, Body } from '@/components/ui';

type Settings = {
  revision: string; projects: Record<string, string>; defaultProject: string;
  triggerWords: string[]; timeZone: string; maxConcurrent: number;
  tools: Record<string, boolean>;
};

export default function Setup({ onLogout }: { onLogout?: () => void }) {
  const [settings, setSettings] = useState<Settings>();
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [project, setProject] = useState('');
  const [path, setPath] = useState('');
  async function load() {
    const data = await api<Settings>('/api/setup');
    setSettings(data); setProject(data.defaultProject); setPath(data.projects[data.defaultProject]);
  }
  useEffect(() => { load().catch(e => setError(e.message)); }, []);
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!settings || busy) return;
    const values = new FormData(e.currentTarget);
    setBusy(true); setError(''); setMessage('');
    try {
      await api('/api/setup', { method: 'PUT', body: {
        revision: settings.revision, defaultProject: project, path,
        triggerWords: String(values.get('words')).split(/[,\s]+/).filter(Boolean),
        timeZone: values.get('zone'), maxConcurrent: Number(values.get('limit')),
      } });
      await load();
      setMessage(onLogout ? 'Saved. Stop setup with Ctrl+C and run ./start dashboard.' : 'Saved. Restart a running bridge to apply all changes.');
    } catch (err: any) { setError(err.message); }
    finally { setBusy(false); }
  }
  return <main className="setup-page">
    <Panel title={onLogout ? 'DnyanAI · Local setup' : 'Project settings'}
      right={onLogout && <button className="btn small" onClick={onLogout}>Sign out</button>}>
      <Body>
        {onLogout && <p className="muted">Set up your first project. Messaging, background jobs and AI services stay off during setup.</p>}
        {settings && <form key={settings.revision} onSubmit={save}>
          <fieldset disabled={busy}>
            <label>Default project<select value={project} onChange={e => {
              setProject(e.target.value); setPath(settings.projects[e.target.value]);
            }}>{Object.keys(settings.projects).map(k => <option key={k}>{k}</option>)}</select></label>
            <label>Existing folder on this computer<input required value={path} onChange={e => setPath(e.target.value)} /></label>
            <label>Trigger words, separated by commas<input name="words" required defaultValue={settings.triggerWords.join(', ')} /></label>
            <label>Time zone<input name="zone" required defaultValue={settings.timeZone} list="zones" />
              <datalist id="zones">{['UTC', ...(Intl.supportedValuesOf?.('timeZone') || [])].map(z => <option key={z} value={z} />)}</datalist>
            </label>
            <label>Simultaneous tasks<input type="number" min={1} max={20} required name="limit" defaultValue={settings.maxConcurrent} /></label>
            <button className="btn primary" type="submit">{busy ? 'Saving…' : 'Save settings'}</button>
          </fieldset>
          <p className="muted small">Optional tools found on PATH</p>
          <ul>{Object.entries(settings.tools).map(([name, present]) =>
            <li key={name}>{name} · {present ? 'found' : 'missing'}</li>)}</ul>
        </form>}
        <p role="alert" className="badc">{error}</p><p role="status">{message}</p>
      </Body>
    </Panel>
  </main>;
}
