'use client';
// Providers > "Smart model & tokens": which model each kind of task gets, and where the Claude tokens go.
// The look follows three 21st.dev components: Settings Panel and Reasoning Effort (aadixc0de), Partition Bar (8starlabs).
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api } from '@/lib/api';
import { ago, cx } from '@/lib/format';
import { Empty, usePoll, useUi } from '@/components/ui';
import { Segmented } from '@/components/Segmented';
import { Habits, Ledger } from './SmartTokens';

type Tier = 'quick' | 'everyday' | 'deep';
const TIERS: { id: Tier; name: string; what: string }[] = [
  { id: 'quick', name: 'Quick', what: 'Questions, status checks and monitor checks. “Is the disk full?”' },
  { id: 'everyday', name: 'Everyday', what: 'Normal changes: fix, add, update, write. “Add a download button.”' },
  { id: 'deep', name: 'Deep', what: 'Production, security, incidents, finding out why. “Why is the API down?”' },
];
const modelName = (m: string) => (/opus/.test(m) ? 'Opus' : /sonnet/.test(m) ? 'Sonnet' : /haiku/.test(m) ? 'Haiku' : m);
const THINK: Record<string, string> = { low: 'Low', medium: 'Medium', high: 'High' };
const SERIES = [['opus', 'Opus'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku']] as const;
const tokens = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${Math.round(n / 1e6)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
const dayName = (d: string) => new Date(d + 'T00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

// type a task and watch which level it lands on; nothing is run
function TryIt() {
  const [task, setTask] = useState('');
  const [result, setResult] = useState<any>(null);
  useEffect(() => {
    if (!task.trim()) { setResult(null); return; }
    let stale = false;
    const timer = setTimeout(() => api('/api/smart/try', { method: 'POST', body: { task } }).then(r => { if (!stale) setResult(r); }).catch(() => {}), 350);
    return () => { stale = true; clearTimeout(timer); };
  }, [task]);
  return <section>
    <h3>Try a task</h3>
    <div className="pr">
      <textarea rows={2} value={task} onChange={e => setTask(e.target.value)} placeholder="Type a task the way you would on WhatsApp…" aria-label="A task to try" />
      <div className="pr-foot">
        <Segmented label="Level it would get" value={result?.tier || ''} options={TIERS.map(t => [t.id, t.name])} />
        {result && <span className="pr-model">{modelName(result.model)}</span>}
      </div>
    </div>
    <p className="pr-hint" aria-live="polite">
      {result ? <>This goes to <b>{modelName(result.model)}</b> because {result.why}.</> : <>Nothing is run. To pick yourself, add <b>use opus</b> or <b>use sonnet</b> to a message.</>}
    </p>
  </section>;
}

function Usage({ t }: { t: any }) {
  const [at, setAt] = useState<string | null>(null);
  const [table, setTable] = useState(false);
  const days: any[] = t.days;
  const total = (d: any) => d.opus + d.sonnet + d.haiku;
  const max = Math.max(1, ...days.map(total));
  const hit = days.find(d => d.date === at);
  const change = t.before.tokens ? Math.round(((t.week.tokens - t.before.tokens) / t.before.tokens) * 100) : null;
  const share = (n: number) => (t.week.tokens ? Math.round((n / t.week.tokens) * 100) : 0);
  const pct = (n: number) => (n > 0 && share(n) === 0 ? '<1%' : `${share(n)}%`);
  return <section>
    <h3>Claude tokens <small>last 7 days, estimated</small></h3>
    <div className="us-total">
      <b>{tokens(t.week.tokens)}</b>
      <span>{change === null ? 'Nothing the week before' : change === 0 ? 'Same as the week before' : `${change > 0 ? 'Up' : 'Down'} ${Math.abs(change)}% on the week before`}</span>
    </div>
    <div className="pb">
      {SERIES.map(([k, l]) => <div key={k} style={{ flexGrow: Math.max(1, share(t.week[k])) }}>
        <i className={k} />
        <strong>{l}</strong>
        <small>{pct(t.week[k])} · {tokens(t.week[k])}</small>
      </div>)}
    </div>

    <div className="us-read">
      <span aria-live="polite">{hit && !table ? <><b>{dayName(hit.date)}</b> {SERIES.map(([k, l]) => `${l} ${tokens(hit[k])}`).join(' · ')}</> : 'Day by day, last 14 days'}</span>
      <button type="button" className="ac-more" onClick={() => setTable(!table)}>{table ? 'Show chart' : 'Show numbers'}</button>
    </div>
    {table ? <div className="us-numbers"><table><thead><tr><th>Day</th>{SERIES.map(([k, l]) => <th key={k}>{l}</th>)}<th>Total</th></tr></thead>
      <tbody>{[...days].reverse().map(d => <tr key={d.date}><td>{dayName(d.date)}</td>{SERIES.map(([k]) => <td key={k}>{tokens(d[k])}</td>)}<td>{tokens(total(d))}</td></tr>)}</tbody></table></div>
      : <div className="us-bars" onMouseLeave={() => setAt(null)}>
        {days.map(d => <button key={d.date} type="button" className={cx('us-col', at && at !== d.date && 'dim')} onMouseEnter={() => setAt(d.date)} onFocus={() => setAt(d.date)} onClick={() => setAt(d.date)}
          aria-label={`${dayName(d.date)}: ${SERIES.map(([k, l]) => `${l} ${tokens(d[k])}`).join(', ')}`}>
          <span className="us-stack">
            {[...SERIES].reverse().map(([k]) => d[k] > 0 && <span key={k} className={k} style={{ height: `${(d[k] / max) * 100}%` }} />)}
          </span>
          <small>{Number(d.date.slice(8))}</small>
        </button>)}
      </div>}

    <div className="us-facts">
      <div title="Compared with doing all of it on Opus"><b>{t.week.cheaperThanOpus}%</b><span>saved by cheaper models, compared with all Opus</span></div>
      <div title="The rest is from the T3 app, where you pick the model yourself"><b>{share(t.week.whatsapp)}%</b><span>came from WhatsApp, the part this page controls</span></div>
    </div>
  </section>;
}

function describeSettings(patch:Record<string,any>,prefix=''):string[]{
  return Object.entries(patch).flatMap(([key,value])=>{
    const label=prefix+key.replace(/([A-Z])/g,' $1').toLowerCase();
    if(value&&typeof value==='object'&&!Array.isArray(value))return describeSettings(value,label+' · ');
    return [label+' → '+(typeof value==='boolean'?(value?'On':'Off'):Array.isArray(value)?value.join(', '):String(value))];
  })
}
export default function SmartModel({ tabs }: { tabs: ReactNode }) {
  const { act, confirm } = useUi();
  const [data, setData] = useState<any>(null);
  const [err, setErr] = useState('');
  const [saving, setSaving] = useState(false);
  const load = useCallback(async () => {
    try { setData(await api('/api/smart')); setErr(''); } catch (e: any) { setErr(e.message); }
  }, []);
  useEffect(() => { load(); }, [load]);
  usePoll(load, 20_000, true);

  if (!data) return <div className="px-view"><div className="px-bar">{tabs}</div><Empty>{err ? `Could not load: ${err}` : 'Loading…'}</Empty></div>;

  const s = data.settings;
  const save = async (patch: any, done: string) => {
    if (!await confirm('Review usage settings', <span className="pr-review-settings">{describeSettings(patch).map(line=><span key={line}>{line}</span>)}</span>, 'Save settings')) return;
    setSaving(true);
    await act(() => api('/api/smart', { method: 'PUT', body: {...patch, revision:data.revision} }), done);
    await load();
    setSaving(false);
  };
  const setLevel = (id: Tier, change: { model?: string; effort?: string }) => {
    save({ tiers: { [id]: { ...s.tiers[id], ...change } } }, 'Saved. The next task uses it.');
  };
  const covered: any[] = data.projects.filter((p: any) => p.claude);
  const recent: any[] = data.recent;

  return <div className="px-view">
    <div className="px-bar">
      {tabs}
      {(err || data.bridgeError) && <span className="badc small" role="alert">{err ? `Refresh failed: ${err}` : `The bridge is not answering: ${data.bridgeError}`}</span>}
    </div>
    <div className="px-sheet sm-grid">
      <div className="sm-left">
        <section>
          <div className="st-row hero">
            <div className="st-text">
              <h2>Smart model</h2>
              <p>{s.enabled ? 'On. Each WhatsApp task gets the cheapest model that can do it well.' : 'Off. Every WhatsApp task uses the project’s usual model.'}
                {' '}{covered.length ? <>Applies to {covered.map(p => `${p.name} (usually ${modelName(p.model)})`).join(', ')}.</> : 'No project runs on Claude right now.'}</p>
            </div>
            <button type="button" role="switch" aria-checked={s.enabled} aria-label="Smart model" className="sw" disabled={saving}
              onClick={() => save({ enabled: !s.enabled }, s.enabled ? 'Smart model is off' : 'Smart model is on')}><span /></button>
          </div>
        </section>

        <section className={cx('sm-tiers', !s.enabled && 'faded')}>
          <h3>Which model for which task</h3>
          {TIERS.map(t => <div key={t.id} className="st-row">
            <div className="st-text"><strong>{t.name}</strong><p>{t.what}</p></div>
            <div className="st-controls">
              <Segmented label={`Model for ${t.name} tasks`} value={s.tiers[t.id].model} disabled={saving} options={data.models.map((m: string) => [m, modelName(m)])} onChange={model => setLevel(t.id, { model })} />
              <div className="st-think"><span>Thinking</span>
                <Segmented label={`Thinking for ${t.name} tasks`} value={s.tiers[t.id].effort} disabled={saving} options={data.efforts.map((e: string) => [e, THINK[e] || e])} onChange={effort => setLevel(t.id, { effort })} />
              </div>
            </div>
          </div>)}
          <p className="st-note">Haiku is the cheapest. Sonnet costs half as much as Opus. Opus is the strongest.</p>
        </section>

        <Habits t={s.tokens} saving={saving} save={save} advisorReady={(data.instances || []).includes(s.tokens.advisor.instance)} />

        <TryIt />
      </div>

      <div className="sm-right">
        <Ledger
          week={data.tokens ? <Usage t={data.tokens} /> : <section><h3>Claude tokens</h3><p className="st-note">Not available{data.tokensError ? `: ${data.tokensError}` : '.'}</p></section>}
          fallback={<>
            <p className="st-note">Nothing in the ledger for this period. Each WhatsApp task adds a row here once the bridge runs this version.{recent.length ? ' Until then, the smart model’s recent choices:' : ''}</p>
            {recent.length > 0 && <ul className="ac">
              {recent.slice(0, 50).map((r, i) => <li key={`${r.at}-${i}`}>
                <div>
                  <span className="ac-task" title={r.task}>{r.task}</span>
                  <span className="ac-why">{TIERS.find(x => x.id === r.tier)?.name}: {r.why}{r.action === 'move' ? ' (new conversation)' : ''}</span>
                </div>
                <span className="ac-meta"><b>{modelName(r.model)}</b><small>{r.project} · {ago(r.at)}</small></span>
              </li>)}
            </ul>}
          </>} />
      </div>
    </div>
  </div>;
}
