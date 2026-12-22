'use client';
// Providers > Control: one place for which AI every WhatsApp chat, group and project uses.
// The same rules file is changed from WhatsApp with "dnyan model …", and the bridge reads it fresh on every task.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Lock, Unlock } from 'lucide-react';
import { api } from '@/lib/api';
import { ago, cx } from '@/lib/format';
import { Empty, usePoll, useUi } from '@/components/ui';
import { Segmented } from '@/components/Segmented';

type Sel = { provider: string; model: string; options?: string[] };
type Rule = { mode: string; provider?: string; model?: string; by?: string; at?: number } | null;
const SHORT: Record<string, string> = { inherit: 'Inherit', usual: 'Usual', smart: 'Smart', save: 'Save', best: 'Best', fixed: 'Fixed' };
const LANE: Record<string, string> = { free: 'free', included: 'subscription', paid: 'Claude' };
const SOURCE: Record<string, string> = { message: 'from the message', chat: 'chat rule', project: 'project rule', default: 'default' };
const selKey = (s: Sel | null | undefined) => (s ? `${s.provider}|${s.model}` : '');
const short = (m = '') => (/opus/.test(m) ? 'Opus' : /sonnet/.test(m) ? 'Sonnet' : /haiku/.test(m) ? 'Haiku' : m);
const until = (ms: number) => {
  const m = Math.max(1, Math.round((ms - Date.now()) / 60000)), h = Math.floor(m / 60);
  return h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : h ? `${h}h ${m % 60}m` : `${m} min`;
};

// every model a rule can be fixed to: the free pool, the subscription accounts and the Claude models
function fixedChoices(d: any): [string, string][] {
  const out: [string, string][] = [];
  if (d.lanes.free) out.push([selKey(d.lanes.free), `${d.lanes.free.model} · free pool`]);
  for (const s of d.lanes.included) out.push([selKey(s), `${s.model} · ${s.provider}`]);
  for (const m of d.models.claude) out.push([`claudeAgent|${m}`, `${short(m)} · Claude`]);
  return out;
}

function RuleRow({ title, sub, rule, inherit, effective, choices, onSave, extra }: {
  title: ReactNode; sub: ReactNode; rule: Rule; inherit: boolean; effective?: any; choices: [string, string][];
  onSave: (rule: Rule) => Promise<void>; extra?: ReactNode;
}) {
  const [mode, setMode] = useState(rule?.mode || (inherit ? 'inherit' : 'usual'));
  useEffect(() => { setMode(rule?.mode || (inherit ? 'inherit' : 'usual')); }, [rule?.mode, inherit]);
  const opts = (inherit ? ['inherit'] : []).concat(['usual', 'smart', 'save', 'best', 'fixed']).map(v => [v, SHORT[v]] as [string, string]);
  const pick = (v: string) => {
    if (v === 'fixed') {setMode(v);return;}                       // waits for a model
    setMode(rule?.mode || (inherit ? 'inherit' : 'usual'));
    onSave(v === 'inherit' ? null : { mode: v });
  };
  const fixedVal = rule?.mode === 'fixed' ? `${rule.provider}|${rule.model}` : '';
  return <li className="cx-row">
    <div className="cx-who">
      <strong>{title}</strong>
      <small>{sub}</small>
    </div>
    <div className="cx-set">
      <Segmented label={`Mode for ${typeof title === 'string' ? title : 'this rule'}`} value={mode} options={opts} onChange={pick} />
      {mode === 'fixed' && <select aria-label="Fixed model" value={fixedVal} onChange={e => { const [provider, model] = e.target.value.split('|'); if (provider) {setMode(rule?.mode || (inherit?'inherit':'usual')); onSave({ mode: 'fixed', provider, model });} }}>
        <option value="">Pick a model…</option>
        {choices.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>}
      {extra}
    </div>
    <p className="cx-now">
      {effective?.first ? <>Now: <b>{short(effective.first.model)}</b> <span>{effective.first.provider}</span>{inherit && !rule && effective.source !== 'default' ? <> · {SOURCE[effective.source]}</> : null}</> : '–'}
      {rule?.by ? <span className="cx-by"> · set by {rule.by}{rule.at ? ` ${ago(rule.at)}` : ''}</span> : null}
    </p>
  </li>;
}

// type a message, see the exact order the bridge would try; nothing is run
function TryIt({ d }: { d: any }) {
  const [task, setTask] = useState('');
  const [project, setProject] = useState('');
  const [chat, setChat] = useState('');
  const [r, setR] = useState<any>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    if (!task.trim()) { setR(null); setErr(''); return; }
    let stale = false;
    const t = setTimeout(() => api('/api/control/try', { method: 'POST', body: { task, project: project || undefined, chat: chat || undefined } })
      .then(x => { if (!stale) { setR(x); setErr(''); } }).catch(e => { if (!stale) setErr(e.message); }), 350);
    return () => { stale = true; clearTimeout(t); };
  }, [task, project, chat,d.revision]);
  return <section>
    <h3>Try a message <small>nothing is run</small></h3>
    <div className="pr">
      <textarea rows={2} value={task} onChange={e => setTask(e.target.value)} placeholder="Type it the way you would on WhatsApp… (add “use free” or “use claude” to steer one message)" aria-label="A message to try" />
      <div className="pr-foot cx-try-foot">
        <select aria-label="Project" value={project} onChange={e => setProject(e.target.value)}>
          <option value="">Default project</option>
          {d.projects.map((p: any) => <option key={p.name} value={p.name}>{p.name}</option>)}
        </select>
        <select aria-label="Chat" value={chat} onChange={e => setChat(e.target.value)}>
          <option value="">No chat rule</option>
          {d.chats.map((c: any) => <option key={c.jid} value={c.jid}>{c.name}</option>)}
        </select>
      </div>
    </div>
    {err && <p className="pr-hint badc">{err}</p>}
    {r && <div className="cx-result" aria-live="polite">
      <p><b>{d.modes.find((m: any) => m.id === r.mode)?.name}</b> ({SOURCE[r.source]}) · {r.tier} · {r.why}{r.private ? ' · automatic free pool excluded' : ''}</p>
      <ol className="cx-chain">
        {r.chain.map((s: Sel, i: number) => {
          const skip = r.skipped.find((k: any) => k.provider === s.provider);
          return <li key={selKey(s)} className={cx(skip && 'off')}>
            <span><b>{short(s.model)}</b><small>{s.provider} · {LANE[r.lanes[i]]}{skip ? ` · paused ${until(skip.until)}` : ''}</small></span>
          </li>;
        })}
      </ol>
    </div>}
  </section>;
}

export default function Control({ tabs }: { tabs: ReactNode }) {
  const { act, confirm } = useUi();
  const [d, setD] = useState<any>(null);
  const [err, setErr] = useState('');
  const [q, setQ] = useState('');
  const load = useCallback(async () => {
    try { setD(await api('/api/control')); setErr(''); } catch (e: any) { setErr(e.message); }
  }, []);
  useEffect(() => { load(); }, [load]);
  usePoll(load, 20_000, true);
  const choices = useMemo(() => (d ? fixedChoices(d) : []), [d]);

  if (!d) return <div className="px-view"><div className="px-bar">{tabs}</div><Empty>{err ? `Could not load: ${err}` : 'Loading…'}</Empty></div>;

  const save = async (scope: string, key: string, rule: Rule, name?: string) => {
    const target = name || key || 'all chats without an override';
    const choice = rule?.mode === 'fixed' ? rule.provider + ' / ' + rule.model : SHORT[rule?.mode || 'inherit'];
    if (!await confirm('Review chat rule', target + ' → ' + choice + '. Applies to future tasks.', 'Save rule')) return;
    await act(() => api('/api/control/rule', { method: 'PUT', body: { scope, key, rule, name,revision:d.revision } }), 'Saved. The next task follows it.');
    await load();
  };
  const togglePrivate = async (name: string) => {
    const list: string[] = d.policy.privateProjects;
    if (!await confirm('Change free pool access?', name + (list.includes(name) ? ' may use the free pool for automatic routing.' : ' will exclude the free pool from automatic routing. Check fixed and usual routes separately.'), 'Apply')) return;
    const next = list.includes(name) ? list.filter(p => p !== name) : [...list, name];
    await act(() => api('/api/control/private', { method: 'PUT', body: { projects: next,revision:d.revision } }), list.includes(name) ? `${name} may now use the free pool.` : `${name} excludes the free pool in automatic routing.`);
    await load();
  };
  const def = d.policy.default?.mode || 'usual';
  const chats = d.chats.filter((c: any) => !q || `${c.name} ${c.project}`.toLowerCase().includes(q.toLowerCase()));
  const offPct = d.savings.total ? Math.round((d.savings.offPaid / d.savings.total) * 100) : null;

  return <div className="px-view">
    <div className="px-bar">
      {tabs}
      {(err || d.bridgeError) && <span className="badc small" role="alert">{err ? `Refresh failed: ${err}` : `The bridge is not answering: ${d.bridgeError}`}</span>}
    </div>
    <div className="px-sheet sm-grid cx">
      <div className="sm-left">
        <section>
          <h3>Default for every chat</h3>
          <div className="cx-default">
            <Segmented label="Default mode" value={def} options={d.modes.filter((m: any) => m.id !== 'fixed').map((m: any) => [m.id, SHORT[m.id]])}
              onChange={v => save('default', '', { mode: v })} />
            <p className="st-note">{d.modes.find((m: any) => m.id === def)?.what}.</p>
          </div>
          <p className="st-note">The most specific rule wins: a hint in the message, then the chat or group, then the project, then this default.
            Accounts with no quota left are skipped until they reset.</p>
        </section>
        <section>
          <h3>Projects</h3>
          <ul className="cx-list">
            {d.projects.map((p: any) => <RuleRow key={p.name} title={p.name} inherit rule={p.rule} effective={p.effective} choices={choices}
              sub={<>usual: {short(p.usual?.model)} ({p.usual?.provider}){p.isDefault ? ' · default project' : ''}</>}
              onSave={rule => save('project', p.name, rule)}
              extra={<button type="button" className={cx('px-btn cx-lock', p.private && 'on')} onClick={() => togglePrivate(p.name)}
                title={p.private ? 'Free pool excluded from automatic routing. Click to allow.' : 'Click to keep this project off the free pool'} aria-pressed={p.private}>
                {p.private ? <Lock size={12} /> : <Unlock size={12} />} {p.private ? 'Auto · private' : 'Free ok'}
              </button>} />)}
          </ul>
        </section>
        <section>
          <div className="cx-head">
            <h3>WhatsApp chats and groups <small>{d.chats.length} recent</small></h3>
            {d.chats.length > 6 && <input type="search" placeholder="Filter…" value={q} onChange={e => setQ(e.target.value)} aria-label="Filter chats" />}
          </div>
          {chats.length ? <ul className="cx-list">
            {chats.map((c: any) => <RuleRow key={c.jid} title={c.name} inherit rule={c.rule} effective={c.effective} choices={choices}
              sub={<>{c.group ? 'group' : 'chat'} · {c.project}{c.routed ? ' (bound)' : ''}{c.lastAt ? ` · ${ago(c.lastAt)}` : ''}</>}
              onSave={rule => save('chat', c.jid, rule, c.name)} />)}
          </ul> : <p className="st-note">No chats yet. A chat shows here after it sends its first task.</p>}
        </section>
      </div>
      <div className="sm-right">
        <TryIt d={d} />
        <section>
          <h3>Accounts <small>{d.quotasAt ? `quota checked ${ago(d.quotasAt)}` : 'quota not checked yet'}</small></h3>
          <ul className="cx-acc">
            {d.providers.map((p: any) => {
              const tone = p.paused || (p.usedPct ?? 0) >= 99.5 ? 'bad' : (p.usedPct ?? 0) >= 75 ? 'warn' : '';
              return <li key={p.id} className={cx('pv-q', tone)}>
                <span><span>{p.id} <small>{LANE[p.lane]}</small></span><b>{p.paused ? `paused ${until(p.paused.until)}` : p.usedPct == null ? '–' : `${p.usedPct}% used`}</b></span>
                <i><em style={{ width: `${Math.min(100, p.usedPct ?? 0)}%` }} /></i>
                {p.paused && <small title={p.paused.reason}>{p.paused.quota ? 'No quota left until it resets' : p.paused.reason || 'Paused after an error'}</small>}
              </li>;
            })}
          </ul>
        </section>
        <section className="sm-recent">
          <h3>Recent choices {offPct != null && <small>{d.savings.offPaid} of the last {d.savings.total} ran off paid Claude ({offPct}%)</small>}</h3>
          {d.recent.length ? <ul className="ac cx-recent">
            {d.recent.map((r: any, i: number) => <li key={i}>
              <span className="px-two">
                <span className="ac-task" title={r.task}>{r.task}</span>
                <small className="ac-why">{r.mode ? `${SHORT[r.mode] || r.mode} (${SOURCE[r.source] || r.source}) · ` : ''}{r.why}{r.action === 'move' ? ' · new conversation' : ''}</small>
              </span>
              <span className="ac-meta"><b>{short(r.model)}</b><small>{LANE[r.lane] || ''} · {r.chatName || r.project} · {ago(r.at)}</small></span>
            </li>)}
          </ul> : <p className="st-note">Nothing yet. Choices show here as tasks come in.</p>}
        </section>
        <section>
          <details className="cx-wa">
            <summary>Change it from WhatsApp</summary>
            <pre>{d.help}</pre>
          </details>
        </section>
      </div>
    </div>
  </div>;
}
