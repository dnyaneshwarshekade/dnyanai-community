'use client';
import MapTools, {type CameraAction} from '@/components/MapTools';
import {clusterProjects, defaults, filterGraph, replayGraph, type MapOptions} from '@/lib/mapGraph';
import { threadHref } from '@/lib/thread';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import {
  Building2, Table2, Atom, Box, Eye, Crosshair, Scan, Orbit, Maximize2, Minimize2, Route, Terminal, Wrench, FilePen, Globe, MessageCircleQuestion, CircleAlert, ExternalLink, ListTree, Square, X, Smartphone, Sparkles, ChevronDown, ChevronRight, ShieldAlert, Hourglass, History as HistoryIcon, Play, Pause, PanelRightClose, PanelRightOpen, PanelBottomClose, PanelBottomOpen, Workflow,
} from 'lucide-react';
import { api } from '@/lib/api';
import { ago, chatName, cx, fmtTime } from '@/lib/format';
import { useAdmin } from '@/components/admin';
import { Body, Btn, Empty, Panel, Pill, Since, Stat, Switch, trackSpotlight, usePoll, useUi } from '@/components/ui';
import QuantumMap, { KIND_LABEL, STATUS_LABEL, isLive } from '@/components/QuantumMap';
import FlowMap from '@/components/FlowMap';
import AgentLanes from '@/components/AgentLanes';
import DnyanIdle from '@/components/DnyanIdle';
import { ConnectionViewer, Shot, type ViewItem } from '@/components/ConnectionViewer';
import { decorate, idleFor, quotaSummary } from '@/lib/insights';
import { TARGET_RANGES, formatDuration, rowKey, rowTitle, summaryParts, usersFrom, type TargetRange, type TargetSummary } from '@/lib/targetCard';
import type { View3D } from '@/components/QuantumMap3D';

const TeamOffice = dynamic(() => import('@/views/TeamOffice'), { ssr: false });
// three.js is only downloaded when someone opens a 3D view
const QuantumMap3D = dynamic(() => import('@/components/QuantumMap3D'), { ssr: false, loading: () => <div className="q3d q3d-loading">Loading 3D view…</div> });
const FlowMap3D = dynamic(() => import('@/components/FlowMap3D'), { ssr: false, loading: () => <div className="q3d q3d-loading">Loading 3D flow view…</div> });
const loadPref = (k: string, d: string) => { try { return localStorage.getItem('dnyanadmin-' + k) || d; } catch { return d; } };
const savePref = (k: string, v: string) => { try { localStorage.setItem('dnyanadmin-' + k, v); } catch {} };

type Target = { id: string; kind: string; label: string };
type Agent = any;
type Snap = any;

const WINDOWS: [string, string][] = [['live', 'Live · 15 min'], ['1h', '1 h'], ['6h', '6 h'], ['24h', '24 h']];
const STATUS_TONE: Record<string, string> = { working: 'info', thinking: 'info', asking: 'warn', done: 'ok', failed: 'bad', stopped: 'bad', idle: '' };
const KIND_TEXT: Record<string, string> = { do: 'Action', access: 'Access', ask: 'Question', result: 'Result', error: 'Error', agent: 'Sub-agent', plan: 'Plan', user: 'Request', think: 'Thinking', system: 'System' };
const PROVIDER: Record<string, string> = { claudeAgent: 'Claude', antigravity: 'Antigravity', codex: 'Codex' };

const Chip = ({ t, count, hot, onClick }: { t: Target; count?: number; hot?: boolean; onClick?: () => void }) => (
  <button type="button" className={cx('tchip', 'k-' + t.kind, hot && 'hot')} title={`${t.label} · ${KIND_LABEL[t.kind] || t.kind}`} onClick={onClick}>
    <span className="tdot" />{t.label}{count ? <span className="tcount">{count}</span> : null}
  </button>
);

function Timeline({ id }: { id: string }) {
  const [data, setData] = useState<any>(null);
  const [err, setErr] = useState('');
  const [view, setView] = useState<number | null>(null);
  useEffect(() => { api('/api/agents/thread?id=' + encodeURIComponent(id)).then(setData).catch(e => setErr(e.message)); }, [id]);
  const items: ViewItem[] = useMemo(() => (data?.events || []).filter((e: any) => e.viewable).map((e: any) => ({ ...e, label: e.label || e.verb })), [data]);
  if (err) return <p className="error">{err}</p>;
  if (!data) return <Empty>Loading…</Empty>;
  if (!data.events.length) return <Empty>No activity recorded.</Empty>;
  const open = (e: any) => { const i = items.findIndex(x => x.id === e.id); if (i >= 0) setView(i); };
  return (
    <>
    <ol className="tline">
      {data.events.map((e: any) => (
        <li key={e.id} className={cx('ev-' + e.kind, e.open && 'open')}>
          <div className="tline-head">
            <span className={cx('kdot', 'ev-' + e.kind)} />
            <span className="tline-kind">{KIND_TEXT[e.kind] || e.kind}</span>
            <span className="muted small">{fmtTime(e.at)}{e.open ? ' · running' : e.status === 'failed' ? ' · failed' : ''}</span>
            {e.target && <Chip t={e.target} />}
            {e.viewable && <button type="button" className="btn ghost small cv-open" onClick={() => open(e)} title="See what the agent saw or did"><Eye size={13} /> Open</button>}
          </div>
          <div className="tline-label">{e.label || e.verb}</div>
          {e.shot && <button type="button" className="cv-tl-shot" onClick={() => open(e)} aria-label={'Open page ' + (e.url || '')}><Shot id={e.id} sensitive={e.sensitive} thumb alt={e.url} /><span className="muted small">{e.url}</span></button>}
          {e.questions?.length > 0 && e.questions.map((q: any, i: number) => (
            <div key={i} className="ask-q"><strong>{q.question}</strong>{q.options?.length > 0 && <div className="ask-opts">{q.options.map((o: string, j: number) => <span key={j} className="ask-opt">{j + 1}. {o}</span>)}</div>}</div>
          ))}
          {e.steps?.length > 0 && <ul className="plan-steps">{e.steps.map((s: any, i: number) => <li key={i} className={'st-' + s.status}>{s.text}</li>)}</ul>}
          {(e.text && e.kind !== 'user') && <pre className="tline-pre">{e.text}</pre>}
          {e.detail && e.detail !== e.label && e.kind !== 'result' && <details><summary>Input</summary><pre className="tline-pre">{e.detail}</pre></details>}
          {e.output && <details><summary>Output</summary><pre className="tline-pre">{e.output}</pre></details>}
        </li>
      ))}
    </ol>
    {view != null && <ConnectionViewer items={items} index={view} onIndex={setView} onClose={() => setView(null)} />}
    </>
  );
}

function AgentCard({ a, origin, b, selected, onSelect, onFocus }: {
  a: Agent; origin: any; b: any; selected: boolean; onSelect: () => void; onFocus: (id: string) => void;
}) {
  const { modal, confirm, act } = useUi();
  const { loadState } = useAdmin();
  const [traceOpen, setTraceOpen] = useState(false);
  const live = isLive(a.status);
  const chips = a.accessing.slice(0, 8);
  const more = a.accessing.length - chips.length;
  const request = origin?.task || a.request?.text || '';
  const shine = a.status === 'working' || a.status === 'thinking';
  return (
    <article id={'agent-' + a.threadId}
      className={cx('acard spotlight-card', 's-' + a.status, a.alert && 'alert-' + a.alert, a.risk && 'risk', selected && 'sel', shine && 'ai-shine')}
      onMouseMove={trackSpotlight}
      onClick={e => { if ((e.target as HTMLElement).closest('button,a,details')) return; onSelect(); }}>
      <header className="acard-head">
        <div className="acard-title">
          <span className={cx('orb', 's-' + a.status)} aria-hidden />
          <strong title={a.title}>{a.title}</strong>
        </div>
        <span className="acard-badges">
          {a.risk && <span className="risk-badge" title="Uses a restricted account or server (read-only)"><ShieldAlert size={12} /> restricted</span>}
          {a.alert === 'stuck' && <span className="alert-badge stuck" title="Live, but nothing new for 10+ minutes"><Hourglass size={12} /> stuck {idleFor(a)}m</span>}
          {a.alert === 'failed' && <span className="alert-badge failed">failed</span>}
          <Pill tone={STATUS_TONE[a.status] || ''}>{STATUS_LABEL[a.status] || a.status}</Pill>
        </span>
      </header>
      <div className="acard-meta">
        <span>{a.project || 'no project'}</span>·<span>{PROVIDER[a.provider] || a.provider}{a.model ? ' ' + a.model.replace(/^claude-/, '') : ''}</span>
        {a.runs > 1 && <>·<span>{a.runs} turns</span></>}
        {a.helper && <Pill tone="helper" dot={false}>helper</Pill>}
        {a.parentThreadId && <Pill dot={false}>delegated</Pill>}
      </div>
      {origin && (
        <div className="acard-origin"><Smartphone size={13} /> <span>{origin.who || '?'} in <strong>{chatName(origin.chat, b)}</strong>{origin.mode && origin.mode !== 'run' ? ' · ' + origin.mode : ''}</span></div>
      )}
      {request && <p className="acard-request clamp" title={request}>{request}</p>}

      <section className="acard-sec now">
        <h4>{live ? 'Doing now' : a.lastAction ? 'Last action' : 'Activity'}</h4>
        {live && a.doing ? (
          <div className={cx('now-row', 'ev-' + a.doing.kind)}>
            <span className="now-spin" aria-hidden />
            <div className="now-text"><span className="now-verb">{a.doing.verb}</span> <span className="clamp">{a.doing.label}</span></div>
            {a.doing.since && <Since t={a.doing.since} />}
          </div>
        ) : a.lastAction ? (
          <div className="now-row idle">
            <div className="now-text clamp">{a.lastAction.label}</div>
            <span className="muted small">{ago(a.lastAction.at)}</span>
          </div>
        ) : <p className="muted small m-0">No tool activity in this window.</p>}
        {(a.doing?.target || (!live && a.lastAction?.target)) && <div className="now-target">→ <Chip t={(live && a.doing?.target) || a.lastAction.target} /></div>}
      </section>

      {a.asking.length > 0 && (
        <section className="acard-sec ask">
          <h4><MessageCircleQuestion size={13} /> Asking you</h4>
          {a.asking.map((q: any, i: number) => (
            <div key={i} className="ask-q">
              {q.questions?.length ? q.questions.map((x: any, j: number) => (
                <div key={j}><strong>{x.question}</strong>{x.options?.length > 0 && <div className="ask-opts">{x.options.map((o: string, k: number) => <span key={k} className="ask-opt">{k + 1}. {o}</span>)}</div>}</div>
              )) : <><strong>{q.label}</strong>{q.detail && <div className="muted small">{q.detail}</div>}</>}
              <div className="muted small">waiting <Since t={q.at} /> · answer from WhatsApp (<code>dnyan answer …</code>) or T3</div>
              {a.link && <a className="btn small primary ask-answer" href={a.link} target="_blank" rel="noopener noreferrer">Answer in T3 <ExternalLink size={12} /></a>}
            </div>
          ))}
        </section>
      )}

      {chips.length > 0 && (
        <section className="acard-sec">
          <h4>Accessing &amp; connected to</h4>
          <div className="chips">
            {chips.map((t: any) => <Chip key={t.id} t={t} count={t.count} hot={t.open || Date.now() - Date.parse(t.lastAt) < 90_000} onClick={() => onFocus(t.id)} />)}
            {more > 0 && <span className="muted small">+{more} more</span>}
          </div>
        </section>
      )}

      {a.plan && a.plan.total > 0 && (
        <section className="acard-sec">
          <h4>Plan · {a.plan.done}/{a.plan.total}</h4>
          <div className="pbar"><span style={{ width: `${(100 * a.plan.done) / a.plan.total}%` }} /></div>
          {a.plan.steps.find((s: any) => s.status !== 'completed') && <div className="muted small clamp">Next: {a.plan.steps.find((s: any) => s.status !== 'completed').text}</div>}
        </section>
      )}

      {a.result && (
        <section className={cx('acard-sec result', a.result.final && 'final')}>
          <h4><Sparkles size={13} /> {a.result.final ? 'Result' : 'Latest reply'} <span className="muted small">· {ago(a.result.at)}</span></h4>
          <p className="result-text">{a.result.text}</p>
          {a.result.text.length > 280 && <button className="linkish" onClick={() => modal(a.title, <pre className="tline-pre">{a.result.text}</pre>)}>Read all</button>}
        </section>
      )}

      {a.strip.length > 0 && (
        <div>
          <div className="strip" aria-label="Recent activity, newest first">
            {a.strip.map((s: any, i: number) => <span key={i} className={cx('tick', 'ev-' + s.kind, s.tk && 'k-' + s.tk, s.open && 'open')} title={`${KIND_TEXT[s.kind] || s.kind}: ${s.label}`} />)}
          </div>
          <div style={{ marginTop: 8 }}>
            <button type="button" className="trace-toggle" aria-expanded={traceOpen} onClick={() => setTraceOpen(o => !o)}>
              {traceOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              Recent trace ({Math.min(6, a.strip.length)})
            </button>
            {traceOpen && (
              <ul className="trace-list">
                {a.strip.slice(0, 6).map((s: any, i: number) => (
                  <li key={i} className={cx('ev-' + s.kind, s.open && 'open')}>
                    <span className="clamp">{s.label || KIND_TEXT[s.kind] || s.kind}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      <footer className="acard-foot">
        <div className="counts">
          <span title="Shell commands"><Terminal size={13} />{a.counts.commands}</span>
          <span title="Tool / MCP calls"><Wrench size={13} />{a.counts.tools}</span>
          <span title="Files written"><FilePen size={13} />{a.counts.files}</span>
          <span title="Web"><Globe size={13} />{a.counts.web}</span>
          {a.counts.errors > 0 && <span className="bad" title="Errors"><CircleAlert size={13} />{a.counts.errors}</span>}
        </div>
        <div className="btn-row">
          <button className="btn small" onClick={() => modal(`Timeline · ${a.title}`, <Timeline id={a.threadId} />)}><ListTree size={14} /> Timeline</button>
          {a.link && <a className="btn ghost small" href={threadHref(a.link)} target="_blank" rel="noopener noreferrer" title="View thread in DnyanAI"><ExternalLink size={14} /> Thread</a>}
          {origin?.live && live && (
            <Btn className="danger small" onClick={async () => {
              if (!(await confirm('Stop this work?', `Stops everything running or queued for "${chatName(origin.chat, b)}". The chat gets a "stopped" message.`, 'Stop', true))) return;
              await act(() => api('/api/stop', { method: 'POST', body: { chat: origin.chat } }), 'Stop requested');
              loadState().catch(() => {});
            }}><Square size={12} /> Stop</Btn>
          )}
        </div>
      </footer>
    </article>
  );
}

/** Side card for a clicked target: who used it, when, what it showed (latest page / filmstrip), its latest actions
 * and, from Team Office history, which teams used it and how each action ended. */
function TargetCard({ t, snap, win, helpers, onClose, onAgent, onTeams }: { t: any; snap: Snap; win: string; helpers: boolean; onClose: () => void; onAgent: (id: string) => void; onTeams: (thread: string) => void }) {
  const { go, auto } = useAdmin();
  const [range, setRange] = useState<TargetRange>('window');
  const [res, setRes] = useState<any | null>(null);
  const [view, setView] = useState<number | null>(null);
  const loadHist = useCallback(() => api(`/api/agents/target?id=${encodeURIComponent(t.id)}&window=${win}&range=${range}${helpers ? '&helpers=1' : ''}&limit=60`)
    .then(r => setRes(r)).catch(() => {}), [t.id, win, helpers, range]);
  useEffect(() => { setRes(null); setView(null); loadHist(); }, [loadHist]);
  // Longer ranges come from stored history and change slowly; only the window view follows live.
  usePoll(loadHist, win === 'live' ? 3000 : 15000, auto && view == null && range === 'window');
  const hist: any[] | null = res?.events || null;
  const summary: TargetSummary | null = res?.history === 'on' ? res.summary : null;
  const events: any[] = hist || (range === 'window' ? snap.feed.filter((e: any) => e.target?.id === t.id) : []);
  const items: ViewItem[] = useMemo(() => (hist || []).filter(e => e.viewable && e.id), [hist]);
  const shots = (hist || []).filter(e => e.shot && e.id);
  const latest = shots[0];
  const open = (id: string) => { const i = items.findIndex(x => x.id === id); if (i >= 0) setView(i); };
  const users = range === 'window'
    ? snap.agents
      .map((a: Agent) => ({ a, acc: a.accessing.find((x: any) => x.id === t.id) }))
      .filter((x: any) => x.acc)
      .sort((x: any, y: any) => (y.acc.lastAt > x.acc.lastAt ? 1 : -1))
      .map(({ a, acc }: any) => ({ threadId: a.threadId, title: a.title, count: acc.count, lastAt: acc.lastAt, open: !!acc.open }))
    : usersFrom(events);
  const meta = summary ? summaryParts(summary) : [`${t.count} uses`, `${users.length} agent(s)`];
  const jump = t.kind === 'service' || t.kind === 'docker' ? ['services', 'Open service logs'] : null;
  return (
    <aside className={cx('tcard', 'k-' + t.kind, t.risk && 'risk', t.active && 't-live', latest && 'has-page')} onClick={e => e.stopPropagation()}>
      <header>
        <span className="tdot" /><strong title={t.label}>{t.label}</strong>
        {t.active && <span className="tcard-live-badge">live</span>}
        <button className="btn ghost small icon" onClick={onClose} aria-label="Close"><X size={14} /></button>
      </header>
      <div className="tcard-meta">
        <span className="tcard-kind">{KIND_LABEL[t.kind] || t.kind}</span>
        {meta.map(m => <span key={m} className={cx(/failure/.test(m) && 'tc-bad', /warning/.test(m) && 'tc-warn')}>· {m}</span>)}
      </div>
      <div className="tcard-range" role="group" aria-label="History range">
        {TARGET_RANGES.map(([k, label]) => (
          <button key={k} type="button" className={cx('tc-range', range === k && 'on')} aria-pressed={range === k} onClick={() => setRange(k)}>{label}</button>
        ))}
      </div>
      {t.risk && <p className="tcard-risk"><ShieldAlert size={13} /> Restricted resource. Read-only unless the owner confirms a specific change.</p>}
      {latest && <>
        <h4>Latest page</h4>
        <button type="button" className="cv-latest" onClick={() => open(latest.id)} title="Open this page">
          <Shot id={latest.id} sensitive={latest.sensitive} thumb={latest.sensitive} alt={latest.title || latest.url} />
          <span className="cv-latest-cap"><span className="clamp">{latest.title || latest.url}</span><span className="muted">{ago(latest.at)}</span></span>
        </button>
        {shots.length > 1 && <div className="cv-film" role="list" aria-label="Pages the agent saw">{shots.slice(1, 9).map(e => (
          <button key={e.id} type="button" role="listitem" className="cv-film-i" onClick={() => open(e.id)} title={`${e.url} · ${ago(e.at)}`}><Shot id={e.id} sensitive={e.sensitive} thumb alt={e.url} /></button>
        ))}</div>}
      </>}
      {summary && summary.teams.length > 0 && <>
        <h4>Teams</h4>
        <div className="tc-teams">{summary.teams.slice(0, 8).map(tm => (
          <span key={tm.id} className="tc-team" title={`${tm.name}: ${tm.count} use(s) in this range`}>{tm.name}<b>{tm.count}</b></span>
        ))}</div>
      </>}
      <h4>Used by</h4>
      {users.length ? <ul className="tcard-list">{users.slice(0, 8).map(u => (
        <li key={u.threadId}><button className="linkish" onClick={() => onAgent(u.threadId)} title={u.title}>{u.title}</button>
          <span className="muted small">{u.count}× · {ago(u.lastAt)}{u.open ? ' · now' : ''}</span></li>
      ))}</ul> : <p className="muted small m-0">{res ? 'No agents in this range.' : 'Loading…'}</p>}
      <h4>Latest actions {items.length > 0 && <span className="cv-hint">click to see what it did</span>}</h4>
      {events.length ? <ul className="tcard-list cv-acts">{events.slice(0, 12).map((e: any, i: number) => (
        <li key={rowKey(e, i)} title={rowTitle(e)}>
          <span className={cx('kdot', 'ev-' + e.kind, e.outcome && 'oc-' + e.outcome)} />
          {e.viewable && e.id ? <button type="button" className="linkish clamp small" onClick={() => open(e.id)}>{e.label || e.verb}</button>
            : <span className="clamp small">{e.label || e.verb}</span>}
          {e.teams?.length > 0 && <button type="button" className="tc-row-team" onClick={() => e.threadId && onTeams(e.threadId)} title="Open this agent in Team Office">{e.teams[0].name}{e.teams.length > 1 ? ` +${e.teams.length - 1}` : ''}</button>}
          {typeof e.exitCode === 'number' && e.exitCode !== 0 && <span className={cx('tc-exit', e.outcome === 'bad' ? 'tc-bad' : 'tc-warn')}>exit {e.exitCode}</span>}
          {e.durationMs != null && <span className="muted small">{formatDuration(e.durationMs)}</span>}
          <span className="muted small">{e.open ? 'now' : ago(e.at)}</span>
        </li>
      ))}</ul> : <p className="muted small m-0">{res || range === 'window' ? `No actions in this ${range === 'window' ? 'window' : 'range'}.` : 'Loading…'}</p>}
      {res?.more && <p className="muted small m-0">Showing the latest {events.length}; older actions are in Team Office.</p>}
      {res?.history === 'error' && <p className="muted small m-0">Team history is unavailable right now.</p>}
      {jump && (
        <div className="tcard-foot">
          <button className="tcard-action-btn" onClick={() => go(jump[0] as any)}>{jump[1]} →</button>
        </div>
      )}
      {view != null && <ConnectionViewer items={items} index={view} onIndex={setView} onClose={() => setView(null)} title={t.label} />}
    </aside>
  );
}

export default function Agents() {
  const [hash, setHash] = useState(() => typeof window === 'undefined' ? '' : location.hash);
  useEffect(() => {
    const sync = () => setHash(location.hash);
    sync();
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);
  const thread = /^#agents\/thread\/([\w.-]+)\/([\w.:-]+)$/.exec(hash);
  if (!thread) return <AgentsDashboard />;
  const [, environment, id] = thread;
  return (
    <div className="thread-page">
      <Panel title="Thread activity" right={<a href="#agents">All agents</a>}>
        <Body>
          <p className="muted small">Read-only · Latest activity first · <a href={`https://app.t3.codes/threads/${environment}/${id}`} target="_blank" rel="noopener noreferrer">Open T3 for replies and approvals ↗</a></p>
          <Timeline key={id} id={id} />
        </Body>
      </Panel>
    </div>
  );
}

function AgentsDashboard() {
  const { state, auto } = useAdmin();
  const { modal } = useUi();
  const [win, setWin] = useState('live');
  const [fitSig, setFitSig] = useState(0);
  const [follow,setFollow] = useState(()=>loadPref('follow','0')==='1' && loadPref('map-view','third')!=='first');
  const [helpers, setHelpers] = useState(false);
  const [snap, setSnap] = useState<Snap>(null);
  const [err, setErr] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  type MapMode = '2d' | '3d' | 'flow' | 'flow3d' | 'teams' | 'teams3d' | 'teamtable';
  const [mode, setMode] = useState<MapMode>('2d');
  const teams = mode === 'teams' || mode === 'teams3d' || mode === 'teamtable';
  const [view, setView] = useState<View3D>('third');
  const [tour, setTour] = useState(false);
  const [full, setFull] = useState(false);
  // activity stream column: 'open' or minimised to a thin rail (more room for the map and agents); remembered per browser
  const [side, setSide] = useState<'open' | 'min'>('open');
  const [cardsMin, setCardsMin] = useState(false);
  useEffect(() => {
    setSide(loadPref('side', 'open') === 'min' ? 'min' : 'open');
    setCardsMin(loadPref('cards', 'open') === 'min');
  }, []);
  const pickSide = (v: 'open' | 'min') => { setSide(v); savePref('side', v); };
  const toggleCards = () => setCardsMin(m => { const next = !m; savePref('cards', next ? 'min' : 'open'); return next; });
  const mapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const syncMap = () => {
      const saved = loadPref('map', '2d');
      setMode(['3d','flow','flow3d','teams','teams3d','teamtable'].includes(saved) ? saved as MapMode : '2d');
      setView(loadPref('map-view', 'third') === 'first' ? 'first' : 'third');
    };
    syncMap();
    window.addEventListener('dnyanadmin-map-change', syncMap);
    return () => window.removeEventListener('dnyanadmin-map-change', syncMap);
  }, []);
  useEffect(() => {
    const on = () => setFull(document.fullscreenElement === mapRef.current);
    document.addEventListener('fullscreenchange', on); return () => document.removeEventListener('fullscreenchange', on);
  }, []);
  const pickMode = (m: MapMode) => { setTour(false); setPlaying(false); setMode(m); savePref('map', m); };
  const pickView = (v: View3D) => { setView(v); savePref('map-view', v); };
  const toggleFull = () => { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); else mapRef.current?.requestFullscreen?.().catch(() => {}); };

  const requestId = useRef(0);
  const load = useCallback(async () => {
    const id = ++requestId.current;
    try {
      const data = await api(`/api/agents?window=${win}&helpers=${helpers ? 1 : 0}`);
      if (id !== requestId.current) return;
      setSnap({ ...decorate(data), includesHelpers: helpers });
      setErr('');
    } catch (e: any) {
      if (id === requestId.current) setErr(e.message);
    }
  }, [win, helpers]);
  useEffect(() => {
    if (!teams) load();
    return () => { requestId.current++; };
  }, [load, teams]);
  usePoll(load, win === 'live' ? 3000 : 10000, auto && !teams);
  // lowest remaining provider quota, for the map core (cached 5 min server side)
  const [quota, setQuota] = useState<ReturnType<typeof quotaSummary>>(null);
  const loadQuota = useCallback(() => api('/api/providers/quotas').then(q => setQuota(quotaSummary(q))).catch(() => {}), []);
  useEffect(() => { if (!teams) loadQuota(); }, [loadQuota,teams]);
  usePoll(loadQuota, 300_000, auto && !teams);

  // ----- replay: scrub the window, links light up at their real time -----
  const [replay, setReplay] = useState<any>(null);       // { from, to, events }
  const [cursor, setCursor] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const replayRequest=useRef(0);
  const startReplay = async () => {
    const request=++replayRequest.current;
    if (replay) { jumpClear();setReplay(null); setPlaying(false); return; }
    try { const r = await api(`/api/agents/replay?window=${win}${helpers ? '&helpers=1' : ''}`); if(request!==replayRequest.current)return;manual();jumpClear();setReplay({...r,snapshot:snap}); setCursor(r.from); setPlaying(true); } catch (e: any) { setErr(e.message); }
  };
  useEffect(() => { replayRequest.current++; setReplay(null); setPlaying(false); }, [win, helpers]);
  useEffect(() => {
    if (!replay || !playing) return;
    const step = (replay.to - replay.from) / 30 / 5 * speed; // whole window in 30 s at 1×
    const id = setInterval(() => setCursor(c => { const n = c + step; if (n >= replay.to) { setPlaying(false); return replay.to; } return n; }), 200);
    return () => clearInterval(id);
  }, [replay, playing, speed]);
  const [options,setOptions] = useState<MapOptions>(defaults);
  const [filters,setFilters] = useState({filter:'',project:'',direction:''});
  const camera = useRef<((action:CameraAction)=>void)|null>(null);
  const three = mode==='3d' || mode==='flow3d', flow = mode==='flow' || mode==='flow3d';
  const root = focus ? 't:'+focus : selected ? 'a:'+selected : '';
  useEffect(()=>{
    const media=matchMedia('(prefers-reduced-motion: reduce)');
    const sync=()=>{if(media.matches){setTour(false);setFollow(false);setOptions(o=>({...o,paused:true}))}};
    sync();media.addEventListener('change',sync);
    return ()=>media.removeEventListener('change',sync);
  },[]);
  const replayed = useMemo(()=>replay && replayGraph(replay,cursor,replay.snapshot),[replay,cursor]);
  const source = replayed || snap;
  const trace = !root?'':root.startsWith('t:') && filters.direction==='down'?'up':filters.direction;
  const graph = useMemo(()=>source && filterGraph(source,filters.filter,filters.project,root,trace),[source,filters,root,trace]);
  const quantum = useMemo(() => {
    if (!graph || flow) return graph;
    const grouped = options.cluster && view !== 'first' && !trace ? clusterProjects(graph,selected) : graph;
    // Keep the WebGL scene within the snapshot's target budget even on a long replay.
    const limit = three ? 40 : 30;
    if (grouped.targets.length <= limit) return grouped;
    const ranked = [...grouped.targets].sort((a,b) => Number(b.id===focus)-Number(a.id===focus)
      || Number(b.active)-Number(a.active) || b.count-a.count);
    const targets = ranked.slice(0,limit);
    const keep = new Set(targets.map(t=>t.id));
    return {...grouped,targets,links:grouped.links.filter(l=>keep.has(l.target))};
  },[graph,options.cluster,view,trace,selected,flow,three,focus]);
  const manual = () => {setTour(false);setFollow(false);savePref('follow','0')};
  const update = (patch:Partial<MapOptions>) => {
    if (patch.paused || patch.locked) manual();
    setOptions(o=>({...o,...patch}));
  };
  const controls = {options,manual,camera,tracing:!!trace,clock:replay?cursor:Date.now()};
  const jump = (key:string) => {
    if(quantum?.agents.some(a=>a.cluster && 'a:'+a.threadId===key)){
      update({cluster:false});change(filters.filter,key.slice('a:project:'.length),'');jumpClear();return;
    }
    manual();setFocus(key.startsWith('t:')?key.slice(2):null);setSelected(key.startsWith('a:')?key.slice(2):null);
    if (key.startsWith('t:') && view==='first') pickView('third');
  };
  const change = (filter:string,project:string,direction:string)=>setFilters({filter,project,direction});
  useEffect(()=>{
    if(three || !mapRef.current)return;
    const media=matchMedia('(prefers-reduced-motion: reduce)');
    const sync=()=>mapRef.current?.querySelectorAll('svg').forEach(svg=>{
      if(!svg.querySelector('animateMotion'))return;
      if(options.paused||media.matches)svg.pauseAnimations?.();else svg.unpauseAnimations?.();
    });
    sync();media.addEventListener('change',sync);
    return ()=>media.removeEventListener('change',sync);
  },[three,mode,options.paused,graph]);
  const [notice,setNotice] = useState('');
  const action = (a:CameraAction) => {
    try {
      if ((a==='save'||a==='restore') && mode==='3d' && view==='first') throw Error('Switch to Orbit to save or restore a camera');
      if (!camera.current) throw Error('3D view unavailable');
      if (a!=='png' && a!=='save') {manual();update({locked:false});}
      if(a==='restore')jumpClear();
      camera.current(a);
      setNotice(a==='save'?'View saved':a==='restore'?'View restored':'');
    } catch(e:any) {setNotice(e.message)}
  };
  const cameraMode = options.locked?'Locked':tour?'Tour':view==='first'?'First person':follow?'Follow':'Orbit';
  const chooseCamera = (v:string) => {
    setTour(v==='Tour'); setFollow(v==='Follow'); savePref('follow',v==='Follow'?'1':'0');
    update({locked:v==='Locked',paused:v==='Tour'||v==='Follow'?false:options.paused});
    pickView(v==='First person'?'first':'third');
    if (v==='Follow'||v==='Tour') jumpClear();
  };
  function jumpClear(){setSelected(null);setFocus(null)}
  const mapSelected = graph?.agents.some(a=>a.threadId===selected)?selected:null;
  const mapFocus = graph?.targets.some(t=>t.id===focus)?focus:null;
  // who asked for it on WhatsApp: running jobs first, then the bridge history
  const b = state?.bridge || {};
  const origins = useMemo(() => {
    const m = new Map<string, any>();
    for (const h of b.history || []) if (h.threadId) m.set(h.threadId, { ...h, live: false });
    for (const p of b.pending || []) if (p.threadId) m.set(p.threadId, { ...p, live: true });
    return m;
  }, [b.history, b.pending]);

  const selectAgent = (id: string | null) => {
    manual();setFocus(null);setSelected(id);
    if (id) requestAnimationFrame(() => document.getElementById('agent-' + id)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }));
  };

  if (teams) return <TeamOffice key={mode} initialView={mode==='teams3d'?'3d':mode==='teamtable'?'table':'2d'}
    initialThread={selected||undefined} initialWindow={win} initialHelpers={helpers}
    onLayout={(target,thread,windowKey,showHelpers)=>{
      setFocus(null);setSelected(thread||null);setHelpers(showHelpers);
      if(WINDOWS.some(([key])=>key===windowKey))setWin(windowKey);
      pickMode(target);
    }}/>;
  if (err && !snap) return <Panel><Empty icon={<CircleAlert size={26} />}>Could not read agent activity: {err}</Empty></Panel>;
  if (!snap) return <Empty>Loading…</Empty>;

  const helpersShown = source.agents.filter((a: Agent) => a.helper).length;
  const helperStatus = snap.includesHelpers !== helpers ? (err ? 'Refresh failed' : 'Updating…')
    : helpers ? (replay ? helpersShown + ' in replay' : helpersShown + ' of ' + snap.helperCount + ' shown')
    : snap.helperCount + ' hidden';
  const s = snap.stats;
  const focusT = focus ? source.targets.find((t: any) => t.id === focus) : null;
  const selectedA = selected ? source.agents.find((a: any) => a.threadId === selected) : null;
  const openTimelineById = (id: string) => {
    const a = snap.agents.find((x: any) => x.threadId === id);
    if (a) modal(`Timeline · ${a.title}`, <Timeline id={a.threadId} />);
  };
  const cards = source.agents
    .filter((a: Agent) => !focus || a.accessing.some((t: any) => t.id === focus))
    .sort((a: Agent, z: Agent) => (Number(isLive(z.status)) - Number(isLive(a.status))) || (z.updatedAt > a.updatedAt ? 1 : -1));
  const feed = source.feed.filter((e: any) => (!focus || e.target?.id === focus) && (!selected || e.threadId === selected)).slice(0, 60);
  const hiddenTargets = (replay ? 0 : snap.hiddenTargets || 0) + graph.targets.length - quantum.targets.length;
  const kinds = [...new Set(graph.targets.map((t: any) => t.kind))] as string[];

  return (
    <div className={cx('agents-fit', !snap.agents.length && 'is-idle', side === 'min' && 'side-min', cardsMin && 'cards-min')}>
      <div className="af-top">
      <div className="grid stats">
        <Stat label="Agents live" value={s.live} sub={`${s.agents} active in window`} tone={s.live ? 'info' : ''} />
        <Stat label="Asking you" value={s.asking} sub="questions / secrets waiting" tone={s.asking ? 'warn' : ''} />
        <Stat label="Live links" value={s.activeLinks} sub="used in the last 90 s" tone={s.activeLinks ? 'ok' : ''} />
        <Stat label="Targets reached" value={s.targets} sub="accounts, servers, repos, APIs" />
        <Stat label="Actions" value={s.actions} sub="commands + tool calls (feed)" />
        <Stat label="Errors" value={s.errors} sub="in this window" tone={s.errors ? 'bad' : ''} />
      </div>
      </div>

      <Panel className="qpanel af-map" title={<h2 className="qtitle"><Atom size={18} /> Connection map</h2>}
        right={<div className="map-right"><div className="toolbar agents-toolbar map-tools">
        <div className="seg" role="group" aria-label="Time window">
          {WINDOWS.map(([k, l]) => <button key={k} className={cx(win === k && 'on')} aria-pressed={win === k} onClick={() => setWin(k)}>{l}</button>)}
        </div>
        <Switch checked={helpers} onChange={value => {
          requestId.current++;
          setHelpers(value);
          if (!value && selectedA?.helper) jumpClear();
          if (!value && focusT && focusT.agents.every(id => source.agents.find(a => a.threadId === id)?.helper)) setFocus(null);
        }} label={<span title="Include Brain, Bridge and Admin background tasks. The map shows up to 30 agents.">Helper runs <small aria-live="polite">({helperStatus})</small></span>} />
        {focusT && <span className="focus-chip">Connected to <Chip t={focusT} /><button className="btn ghost icon small" aria-label="Clear filter" onClick={() => setFocus(null)}><X size={14} /></button></span>}
        {selected && <span className="focus-chip" title={selectedA?.title}>Agent: {selectedA ? (selectedA.title.length > 22 ? selectedA.title.slice(0, 21) + '…' : selectedA.title) : 'Filtered'}<button className="btn ghost icon small" aria-label="Clear agent filter" onClick={() => setSelected(null)}><X size={14} /></button></span>}
        {err && <span className="badc small" role="alert">Refresh failed: {err}</span>}
      </div><div className="legend">{kinds.map(k => <span key={k} className={cx('lg', 'k-' + k)}><span className="tdot" />{KIND_LABEL[k] || k}</span>)}{hiddenTargets > 0 && <span className="muted small">+{hiddenTargets} quieter targets hidden</span>}</div></div>}>
        <div ref={mapRef} className={cx('qmap-host', options.paused && 'freeze', full && 'is-full', mode === '3d' && 'is-3d', (mode === 'flow' || mode === 'flow3d') && 'is-flow')}>
          <div className="qmap-ctrl">
            <div className="seg" role="group" aria-label="Layout">
              <button className={cx(!flow && 'on')} aria-pressed={!flow} onClick={()=>pickMode(three?'3d':'2d')} title="Agent network and delegation"><Atom size={14}/> Quantum</button>
              <button className={cx(flow && 'on')} aria-pressed={flow} onClick={()=>pickMode(three?'flow3d':'flow')} title="Resources and operations"><Workflow size={14}/> Flow</button>
              <button aria-pressed={false} onClick={()=>pickMode(three?'teams3d':'teams')} title="Team Office"><Building2 size={14}/> Teams</button>
            </div>
            <div className="seg" role="group" aria-label="Dimension">
              <button className={cx(!three && 'on')} aria-pressed={!three} onClick={()=>pickMode(flow?'flow':'2d')} title={flow?'Flow 2D':'Quantum 2D'}>2D</button>
              <button className={cx(three && 'on')} aria-pressed={three} onClick={()=>pickMode(flow?'flow3d':'3d')} title={flow?'Flow 3D':'Quantum 3D'}><Box size={13}/> 3D</button>
              <button aria-pressed={false} onClick={()=>pickMode('teamtable')} title="Team activity tables"><Table2 size={13}/> Table</button>
            </div>
            <MapTools {...filters} direction={trace} {...{source,graph,root,jump,change,options,update,action}} is3d={three} stamp={new Date(replay?cursor:Date.now()).toLocaleString()}/>
            {three && <>
              <select aria-label="Camera" value={flow && !options.locked?'Orbit':cameraMode} onChange={e=>chooseCamera(e.target.value)}>
                {(flow?['Orbit','Locked']:['Orbit','First person','Tour',...(!replay?['Follow']:[]),'Locked']).map(x=><option key={x} value={x}>{x==='Follow'?'Follow live':x}</option>)}
              </select>
              <button className="btn small" onClick={()=>{jumpClear();chooseCamera('Orbit');setFitSig(x=>x+1);action('fit')}}><Scan size={14}/> Fit</button>
            </>}
            {three && !flow && view==='third' && <div className="seg" aria-label="Zoom" role="group"><button disabled={options.locked} aria-label="Zoom out" onClick={()=>action('out')}>−</button><button disabled={options.locked} aria-label="Zoom in" onClick={()=>action('in')}>+</button></div>}
            <button className="btn small" aria-pressed={options.paused} onClick={()=>update({paused:!options.paused})}>{options.paused?'Resume motion':'Pause motion'}</button>
            <span className="map-stamp" data-replay={!!replay}>{replay?'Replay · estimated activity':win==='live' && auto?'● Live':auto?win:'Updates paused'}</span>
            {notice && <button role="status" onClick={()=>setNotice('')}>{notice} ×</button>}
            {(replay || snap.agents.length > 0) && <button className={cx('btn small', replay && 'is-on')} aria-pressed={!!replay} onClick={startReplay} title="Play back this time window"><HistoryIcon size={14} /> {replay ? 'Exit replay' : 'Replay'}</button>}
            <button className="btn ghost small" onClick={toggleFull} title="Full screen">{full ? <Minimize2 size={14} /> : <Maximize2 size={14} />} {full ? 'Exit' : 'Full screen'}</button>
          </div>
          {mapFocus && focusT && !replay && <TargetCard key={JSON.stringify([focusT.id, win, helpers])} t={focusT} snap={snap} win={win} helpers={helpers} onClose={() => setFocus(null)} onAgent={id => { setFocus(null); selectAgent(id); }} onTeams={thread => { setFocus(null); setSelected(thread); pickMode(three ? 'teams3d' : 'teams'); }} />}
          {!graph.agents.length && (replay || snap.agents.length)
            ? <div className="map-empty" role="status">{!source.agents.length?'No recorded activity at this time.':'No matching agents.'} <button className="btn small" onClick={()=>{change('','','');jumpClear()}}>Clear filters</button></div>
            : !source.agents.length
            ? <DnyanIdle note={win === 'live' ? 'No agent activity in the last 15 min. Pick a longer window to see earlier work.' : 'No agent activity in this window.'} />
            : mode === '3d'
              ? <QuantumMap3D agents={quantum.agents} targets={quantum.targets} links={quantum.links} agentLinks={quantum.agentLinks}
                  selected={mapSelected} focus={mapFocus} view={view} tour={tour} onSelect={id=>jump(id?'a:'+id:'')} onFocus={id=>jump(id?'t:'+id:'')} onView={v=>chooseCamera(v==='first'?'First person':'Orbit')} fitSignal={fitSig} follow={follow} tools={controls} quota={replay?null:quota} />
              : mode === 'flow3d'
                ? <FlowMap3D tracing={!!trace} agents={graph.agents} targets={graph.targets} links={graph.links} feed={graph.feed}
                    selected={mapSelected} focus={mapFocus} onSelect={id=>jump(id?'a:'+id:'')} onFocus={id=>jump(id?'t:'+id:'')} historyMode={!!replay} onOpenTimeline={openTimelineById} tools={controls} quota={replay?null:quota} />
                : mode === 'flow'
                  ? <FlowMap tracing={!!trace} agents={graph.agents} targets={graph.targets} links={graph.links} feed={graph.feed}
                      selected={mapSelected} focus={mapFocus} onSelect={id=>jump(id?'a:'+id:'')} onFocus={id=>jump(id?'t:'+id:'')} historyMode={!!replay} onOpenTimeline={openTimelineById} />
                  : <QuantumMap agents={quantum.agents} targets={quantum.targets} links={quantum.links} agentLinks={quantum.agentLinks}
                      selected={mapSelected} focus={mapFocus} onSelect={id=>jump(id?'a:'+id:'')} onFocus={id=>jump(id?'t:'+id:'')} />}
        {replay && (
          <div className="replay-bar">
            <button className="btn small icon" onClick={() => { if (cursor >= replay.to) setCursor(replay.from); setPlaying(x => !x); }} aria-label={playing ? 'Pause' : 'Play'}>{playing ? <Pause size={14} /> : <Play size={14} />}</button>
            <input type="range" min={replay.from} max={replay.to} step={(replay.to - replay.from) / 1000} value={cursor} aria-label="Replay time"
              onChange={e => { setPlaying(false); setCursor(+e.target.value); }} />
            <span className="replay-time">{fmtTime(new Date(cursor).toISOString())}</span>
            <span className="muted small">{replayed?.inSpan || 0} events · {replay.events.length} total {replay.truncated && "· Partial history"}</span>
            <div className="seg" role="group" aria-label="Speed">{[1, 4].map(x => <button key={x} className={cx(speed === x && 'on')} onClick={() => setSpeed(x)}>{x}×</button>)}</div>
          </div>
        )}
        </div>
        <p className="qhint muted small">{mode === '3d'
          ? (view === 'first' ? 'You are the agent: drag to look, W A S D to move, Q/E down/up, [ ] to jump between agents, Esc for 3rd person. Live agents show a screen with what they are doing now.'
            : 'Drag to orbit, scroll to zoom, click an agent to fly to it, a target to see who uses it. Press F (map focused) for 1st person. Floating screens = running tasks.')
          : mode === 'flow3d'
            ? 'Drag to orbit in 3D, scroll to zoom, double-click to reset view, and click any 3D category or arc node to inspect telemetry and recent actions.'
            : mode === 'flow'
              ? 'Pick a category in the middle column to fan out connected agents or targets, then click any node to inspect telemetry, activity rate, and recent actions.'
              : 'Click an agent to follow it, a target to see who uses it. Moving photons = used in the last 90 s. A ringed target is shared by several agents.'}</p>
      </Panel>

      <div className="af-lanes"><AgentLanes
        agents={graph.agents}
        agentLinks={graph.agentLinks || []}
        selected={selected}
        onSelect={id => selectAgent(selected === id ? null : id)}
        onTimeline={a => replay ? modal('Recorded activity', <div>{source.feed.filter(e=>e.threadId===a.threadId).map(e=><p key={e.id}>{fmtTime(e.at)} · {e.verb} {e.label}</p>)}</div>) : modal(`Timeline · ${a.title}`, <Timeline id={a.threadId} />)}
      /></div>

      <Panel className="af-cards"
        title={<h2 className="qtitle">{replay?'Agents at replay time':'Agents'} <span className="muted small">{cards.length}</span>{!replay && cardsMin && s.live > 0 && <Pill tone="info">{s.live} live</Pill>}</h2>}
        right={<span className="af-cards-r">
          <span className="muted small af-cards-hint">live first · click a card to follow it on the map</span>
          <button type="button" className="btn ghost small icon" onClick={toggleCards} aria-pressed={cardsMin}
            title={cardsMin ? 'Show agent cards' : 'Minimise: give the map more room'}
            aria-label={cardsMin ? 'Show agent cards' : 'Minimise agent cards'}>
            {cardsMin ? <PanelBottomOpen size={15} /> : <PanelBottomClose size={15} />}
          </button>
        </span>}>
        {!cardsMin && (
        <Body>
          {cards.length
            ? <div className="agent-grid">{cards.map((a: Agent) => (
                replay ? <button key={a.threadId} className="map-row" aria-pressed={selected===a.threadId} onClick={()=>jump('a:'+a.threadId)}>
                  {a.title} · {a.status}<small>{fmtTime(a.updatedAt)} · {a.lastAction?.verb} {a.lastAction?.label}</small>
                </button> : <AgentCard key={a.threadId} a={a} origin={origins.get(a.threadId)} b={b} selected={selected === a.threadId}
                  onSelect={() => selectAgent(selected === a.threadId ? null : a.threadId)} onFocus={id => setFocus(f => (f === id ? null : id))} />
              ))}</div>
            : <Empty>{snap.agents.length ? 'No agents match.' : 'No agents running. Dnyan is off duty (see the map).'}</Empty>}
        </Body>
        )}
      </Panel>
      {side === 'min' ? (
        <aside className="af-side af-rail" aria-label="Activity stream (minimised)">
          <button type="button" className="af-rail-btn" onClick={() => pickSide('open')} title="Show the activity stream" aria-label="Show the activity stream">
            <PanelRightOpen size={16} />
            {feed.some((e: any) => e.open) && <span className="now-spin sm" aria-hidden />}
            <span className="af-rail-n">{feed.length}</span>
            <span className="af-rail-t">Activity stream</span>
          </button>
        </aside>
      ) : (
      <Panel className="af-side" title={replay?'Replay activity':'Activity stream'} right={<span className="af-side-r"><span className="muted small">{replay?fmtTime(new Date(cursor).toISOString()):win === 'live' ? 'every 3 s' : 'every 10 s'}</span>
        <button type="button" className="btn ghost small icon" onClick={() => pickSide('min')} title="Minimise: give the map and agents more room" aria-label="Minimise the activity stream"><PanelRightClose size={15} /></button></span>}>
        <Body flush>
          {feed.length ? (
            <ul className="feed">
              {feed.map((e: any) => (
                <li key={e.threadId + e.id} className={cx('ev-' + e.kind, e.open && 'open')}>
                  <span className={cx('kdot', 'ev-' + e.kind)} />
                  <div className="feed-main">
                    <div className="feed-top">
                      <button className="linkish feed-agent" onClick={() => selectAgent(e.threadId)} title={e.agent}>{e.agent}</button>
                      <span className="muted small">{ago(e.at)}</span>
                    </div>
                    <div className="feed-label clamp">{e.open && <span className="now-spin sm" aria-hidden />}{e.label || e.verb}</div>
                    {e.target && <Chip t={e.target} onClick={() => jump(focus===e.target.id?'':'t:'+e.target.id)} />}
                  </div>
                </li>
              ))}
            </ul>
          ) : <Empty>Nothing yet.</Empty>}
        </Body>
      </Panel>
      )}
    </div>
  );
}
