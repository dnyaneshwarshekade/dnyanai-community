'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { Btn, Empty, useUi } from '@/components/ui';

type Target = { id: string; kind: string; file: string; dir: string | null; status: string };
type Permanent = { settings: { enabled: boolean; syncGlobalClaude: boolean; syncProjectFiles: boolean }; text: string; file: string; targets: Target[] };
type Project = { name: string; path?: string; dir: string | null; repos: string[]; deployBranch?: string; model?: string;
  instructions: string; file: string | null; content: string; groups: string[]; error?: string };
type Loaded = { defaultProject?: string; permanent: Permanent; projects: Project[] };

const ALL = '';
const STATUS: Record<string, [string, string]> = {
  synced: ['up to date', 'okc'], out_of_date: ['old text', 'warnc'], missing: ['not written yet', 'warnc'], left_over: ['still has the text', 'warnc'], off: ['empty', 'muted'],
};
const short = (file: string) => file.replace(/^\/home\/[^/]+/, '~').replace(/\/providers\/antigravity\/([^/]{6})[^/]*/, '/providers/antigravity/$1…');
const fromHash = () => { try { return decodeURIComponent(location.hash.split('/')[2] || ''); } catch { return ''; } };

/** What the assistant is told: general text for every chat, and extra text for each project. */
export default function Instructions({ setDirty }: { setDirty: (dirty: boolean) => void }) {
  const { confirm, act } = useUi();
  const [data, setData] = useState<Loaded>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [pick, setPick] = useState(ALL);
  // Unsaved text per item, so moving between items never loses an edit.
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    try { setData(await api<Loaded>('/api/projects')); setError(''); } catch (e) { setError((e as Error).message); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const open = () => { if (location.hash.startsWith('#studio/instructions/')) setPick(fromHash()); };
    open();
    window.addEventListener('hashchange', open);
    return () => window.removeEventListener('hashchange', open);
  }, []);
  const edited = Object.keys(drafts).length > 0;
  useEffect(() => { setDirty(edited); return () => setDirty(false); }, [edited, setDirty]);

  if (!data) return error ? <p role="alert">{error}</p> : <Empty>Loading instructions…</Empty>;

  const { permanent: perm, projects } = data;
  const project = projects.find(p => p.name === pick);
  const key = project ? project.name : ALL;
  const saved = project ? project.content : perm.text;
  const text = drafts[key] ?? saved;
  const on = perm.settings.enabled && (project ? perm.settings.syncProjectFiles : perm.settings.syncGlobalClaude);
  const files = perm.targets.filter(t => project ? t.dir && t.dir === project.dir : !t.dir);
  const stale = files.some(t => !['synced', 'off'].includes(t.status));
  const sharing = project ? projects.filter(p => p !== project && p.dir && p.dir === project.dir).map(p => p.name) : [];

  const draft = (name: string, value: string, base: string) => setDrafts(d => {
    const { [name]: _, ...rest } = d;
    return value === base ? rest : { ...rest, [name]: value };
  });
  const run = async (job: () => Promise<unknown>, done: string) => {
    setBusy(true);
    const ok = await act(job, done);
    if (ok) await load();
    setBusy(false);
    return !!ok;
  };
  const save = async () => {
    const ok = await run(() => project
      ? api('/api/projects/instructions', { method: 'PUT', body: { project: project.name, content: text } })
      : api('/api/permanent-instructions', { method: 'PUT', body: { content: text } }),
    perm.settings.enabled ? 'Saved. The next task uses it.' : 'Saved, but instructions are off.');
    if (ok) setDrafts(({ [key]: _, ...rest }) => rest);
  };
  const toggle = async () => {
    const next = !perm.settings.enabled;
    if (!next && !(await confirm('Stop giving these instructions?',
      'The text is removed from every file the assistant reads, for all chats and all projects. It will no longer know your reply style, privacy rules, work modes or project notes. Your text is kept here.', 'Turn off', true))) return;
    await run(() => api('/api/permanent-instructions', { method: 'PUT', body: { settings: { enabled: next, syncGlobalClaude: true, syncProjectFiles: true } } }),
      next ? 'Instructions are on' : 'Instructions are off');
  };
  const about = (p: Project) => [
    p.name === data.defaultProject && 'used when no project is named',
    p.groups.length > 0 && `group rule: ${p.groups.join(', ')}`,
    p.model,
  ].filter(Boolean).join(' · ') || `used when a message says project:${p.name}`;

  return <div className="rl in">
    <section className="panel" aria-label="Who the instructions are for">
      <div className="rl-head"><h3>What the assistant is told</h3></div>
      <div className="in-list">
        <button type="button" aria-pressed={key === ALL} onClick={() => setPick(ALL)}>
          <strong>All chats{ALL in drafts && <em>edited</em>}</strong><span>General rules, for every project</span></button>
        <h4>Extra for one project</h4>
        {projects.map(p => <button type="button" key={p.name} aria-pressed={key === p.name} onClick={() => setPick(p.name)}>
          <strong>{p.name}{p.name in drafts && <em>edited</em>}</strong><span>{about(p)}</span></button>)}
        {!projects.length && <p className="rl-foot">No projects. Add one in Config.</p>}
      </div>
      <div className="rl-fixed">
        <div className="in-switch"><span><strong>Give these to the assistant</strong></span>
          <button type="button" role="switch" className="sw" aria-checked={perm.settings.enabled} aria-label="Give these to the assistant" disabled={busy} onClick={toggle}><span /></button></div>
        <p>Which chat uses which project is set in <a className="rl-link" href="#studio/rules">WhatsApp rules</a>.</p>
      </div>
    </section>

    <section className="panel rl-edit" aria-label="Edit the instructions">
      <div className="rl-head">
        <h3>{project ? project.name : 'All chats'}</h3>
        <div className="btn-row">
          {key in drafts && <Btn className="small" disabled={busy} onClick={() => draft(key, saved, saved)}>Undo edits</Btn>}
          <Btn className="small primary" disabled={busy || !(key in drafts) || (!project && !text.trim())} onClick={save}>Save</Btn>
        </div>
      </div>
      {project && <dl className="in-about">
        <dt>Folder</dt><dd>{project.path || 'not set'}{sharing.length > 0 && ` (shared with ${sharing.join(', ')})`}</dd>
        {project.repos.length > 0 && <><dt>Repositories</dt><dd>{project.repos.join(', ')}</dd></>}
        <dt>Deploy branch</dt><dd>{project.deployBranch || 'not set, so there is no QA step before a deploy'}</dd>
        {project.instructions && <><dt>Also told</dt><dd>{project.instructions} <a className="rl-link" href="#config">Change in Config</a></dd></>}
      </dl>}
      <textarea className="code" aria-label={project ? `Instructions for ${project.name}` : 'Instructions for all chats'} spellCheck={false} value={text}
        placeholder="Nothing yet. Write what the assistant should know when it works on this project."
        onChange={e => draft(key, e.target.value, saved)} />
      <div className="rl-foot">
        {(error || project?.error) && <span role="alert" className="error">{error || project?.error}</span>}
        <details className="in-files"><summary>{!on ? 'Off. The assistant does not get this text.'
          : files.every(t => t.status === 'synced' || t.status === 'off') ? `The assistant reads this from ${files.length} file${files.length === 1 ? '' : 's'}, all up to date` : 'Some files do not match the saved text'}</summary>
          <ul>{files.map(t => { const [label, tone] = STATUS[t.status] || [t.status, 'muted'];
            return <li key={t.id}><code title={t.file}>{short(t.file)}</code><span className={tone}>{label}</span></li>; })}</ul>
        </details>
        {stale && <Btn className="small" disabled={busy} onClick={() => run(() => api('/api/permanent-instructions/sync', { method: 'POST', body: {} }), 'All files match the saved text')}>Fix the files</Btn>}
      </div>
    </section>
  </div>;
}
