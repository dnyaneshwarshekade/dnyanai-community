'use client';
// Dnyanbrain: what the long-term memory has learned, in 2D, 3D and list views, plus how it is fed and what it recalls.
// Data: /api/brain/* (read-only proxy to ~/apps/dnyanbrain). See docs/dnyanbrain-page-poc-poa.md
import { BrainGroups } from './BrainGroups';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BrainExplorer } from './BrainExplorer';
import { BrainCircuit, Maximize2, Minimize2, Search, Sparkles, X } from 'lucide-react';
import { Diagnostics, EvidenceLink, Timeline, ConflictReview, QualityQueue, ReportEvidence } from './BrainEvidence';
import { frontend } from '@/lib/version';
import { api } from '@/lib/api';
import { ago, cx } from '@/lib/format';
import { Body, Btn, Empty, Panel, Pill, Stat, usePoll, useUi } from '@/components/ui';
import { KIND_COLOR, projectColor, topicColor, type BrainMap, type Fire } from '@/components/Brain3D';
import { PeopleView, ViewSwitch, type BrainView } from '@/views/BrainNight';

type Tab = 'topics' | 'recalls' | 'ask' | 'feeding' | 'memory';
const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 0);

export default function Brain() {
  const [health, setHealth] = useState<any>(null);
  const [map, setMap] = useState<BrainMap | null>(null);
  const [building, setBuilding] = useState(false);
  const [recalls, setRecalls] = useState<any[]>([]);
  const [err, setErr] = useState('');
  const [tab, setTab] = useState<Tab>('topics');
  const [fire, setFire] = useState<Fire | null>(null);
  const [focus, setFocus] = useState<{ id: number; key: number } | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [mem, setMem] = useState<any>(null);
  const { confirm, toast } = useUi();
  const [draft, setDraft] = useState<string | null>(null);   // the text being corrected
  const [deleted, setDeleted] = useState<string | null>(null); // last deleted id, for Undo
  const [saving, setSaving] = useState(false);
  const [q, setQ] = useState(''); const [asking, setAsking] = useState(false); const [ask, setAsk] = useState<any>(null);
  const [openRecall, setOpenRecall] = useState<string | null>(null);
  const [banner, setBanner] = useState<string>('');
  const [full, setFull] = useState(false);
  const [view, setView] = useState<BrainView>('map');
  const lastRecall = useRef<string | null>(null);
  const sceneRef = useRef<HTMLDivElement>(null);

  const loadMap = useCallback(async (version?: string) => {
    try {
      const m = await api('/api/brain/map' + (version ? '?version=' + encodeURIComponent(version) : ''));
      if (m.building) { setBuilding(true); setTimeout(() => loadMap(), 3000); return; }
      setBuilding(false);
      if (!m.unchanged) setMap(m);
    } catch (e: any) { setErr(e.message); }
  }, []);
  // fire the hits of a recall; old shadow entries have no ids, match them by title + ref
  const idsOf = useCallback((mems: any[]) => {
    if (!map) return [];
    return mems.map(m => m.id && map.nodes.id.includes(m.id) ? m.id
      : map.nodes.id[map.nodes.title.findIndex(t => t && m.title && t.slice(0, 60) === String(m.title).slice(0, 60))]).filter(Boolean) as string[];
  }, [map]);
  const fireRecall = useCallback((r: any) => { const ids = idsOf(r.memories || []); setFire({ ids, key: Date.now(), label: r.task }); return ids.length; }, [idsOf]);

  const poll = useCallback(async () => {
    const [h, r] = await Promise.all([api('/api/brain/health'), api('/api/brain/recalls?n=25').catch(() => ({ recalls: [] }))]);
    setHealth(h); setErr(h.ok ? '' : h.error || 'dnyanbrain is not answering');
    setRecalls(r.recalls || []);
    const top = r.recalls?.[0];
    if (top && lastRecall.current && top.id !== lastRecall.current) {
      const n = fireRecall(top);
      setBanner(`Recalled ${top.memories.length} memor${top.memories.length === 1 ? 'y' : 'ies'}${n ? '' : ' (not on the map yet)'} for: ${top.task}`);
      setTimeout(() => setBanner(''), 9000);
    }
    if (top) lastRecall.current = top.id;
    return h;
  }, [fireRecall]);

  useEffect(() => { poll().catch(e => setErr(e.message)); loadMap(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  usePoll(async () => { const h = await poll(); if (map && h?.ok && `${h.memories}` !== map.version.split(':')[0]) loadMap(map.version); }, 5000, true);

  useEffect(() => {
    if (!sel) { setMem(null); return; }
    let live = true; setTab('memory'); setMem(null); setDraft(null);
    api('/api/brain/memory?id=' + encodeURIComponent(sel)).then(m => { if (live) setMem(m); }).catch(e => { if (live) setMem({ error: e.message }); });
    return () => { live = false; };
  }, [sel]);
  async function change(path: string, body: any, done: string) {
    setSaving(true);
    try { await api(path, { method: 'POST', body }); toast(done, 'ok'); return true; }
    catch (e: any) { toast(e.message, 'bad'); return false; }
    finally { setSaving(false); }
  }
  async function saveEdit() {
    if (!sel || draft == null) return;
    if (!(await change('/api/brain/edit', { id: sel, text: draft, revision: mem.revision }, 'Memory corrected'))) return;
    setDraft(null); setAsk(null);
    setMem(await api('/api/brain/memory?id=' + encodeURIComponent(sel)).catch(e => ({ error: e.message })));
  }
  async function forget() {
    if (!sel || !(await confirm('Forget this source?', `Retire this memory and its ${mem.passages || 0} indexed passages. Previously cached answers for it will no longer match. Separate summaries may need review. You can undo this.`, 'Forget', true))) return;
    const id = sel;
    if (!(await change('/api/brain/forget', { id, revision: mem.revision }, 'Memory retired'))) return;
    setDeleted(id); setSel(null); setAsk(null);
  }
  async function undo() {
    const id = deleted;
    if (!id || !(await change('/api/brain/restore', { id }, 'Memory restored'))) return;
    setDeleted(null); setSel(id);
  }

  useEffect(() => {
    const f = () => setFull(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', f); return () => document.removeEventListener('fullscreenchange', f);
  }, []);

  const doAsk = async (recall: boolean) => {
    const question = q.trim();
    if (asking || question.length < 3) return;
    setAsking(true); setTab('ask'); setAsk(null);
    if (window.innerWidth < 1024) document.querySelector('.br-side')?.scrollIntoView({block:'start'});
    try {
      if (recall) {
        const r = await api('/api/brain/recall', { method: 'POST', body: { text: question, k: 8 } });
        setAsk({ q: question, ...r });
        setFire({ ids: idsOf(r.memories), key: Date.now(), label: question });
      } else {
        setFire(null);
        const r = await api('/api/brain/ask', { method: 'POST', body: { question } });
        setAsk({ q: question, ...r, isAnswer: true });
      }
    } catch (er: any) { setAsk({ q: question, error: er.message }); }
    finally { setAsking(false); }
  };

  const counts = useMemo(() => {
    if (!map) return { kinds: {} as Record<string, number>, projects: {} as Record<string, number>, today: 0, week: 0 };
    const kinds: Record<string, number> = {}, projects: Record<string, number> = {}; let today = 0, week = 0; const now = Date.now() / 1000;
    map.nodes.kind.forEach((k, i) => { const kn = map.kinds[k]; kinds[kn] = (kinds[kn] || 0) + 1; const p = map.projects[map.nodes.project[i]]; projects[p] = (projects[p] || 0) + 1;
      if (now - map.nodes.ts[i] < 86400) today++; if (now - map.nodes.ts[i] < 7 * 86400) week++; });
    return { kinds, projects, today, week };
  }, [map]);
  const sources = health?.sources || [];
  const srcErr = sources.filter((s: any) => s.error).length;
  const topicsBySize = useMemo(() => (map ? [...map.topics].sort((a, b) => b.size - a.size) : []), [map]);
  const maxTopic = topicsBySize[0]?.size || 1;
  const toggleFull = () => { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); else sceneRef.current?.requestFullscreen?.().catch(() => {}); };
  const memRow = (m: any) => (
    <li key={m.id + (m.score ?? '')}>
      <button type="button" className="br-mem" onClick={() => m.id && setSel(m.id)} disabled={!m.id}>
        <span className="br-dot" style={{ background: KIND_COLOR[m.kind] || KIND_COLOR.other }} />
        <span className="br-mem-t">{m.title}</span>
        {m.score != null && <span className="br-score" title="relevance score">{Number(m.score).toFixed(2)}</span>}
      </button>
      {m.citation && <EvidenceLink key={m.citation} citation={m.citation} label={m.label} />}
    </li>
  );

  const switcher = <ViewSwitch view={view} onView={setView} />;

  return (
    <div className="pg br-fit">
      <div className="grid stats pg-stats">
        <Stat label="Memories" value={health?.memories ?? map?.memories ?? '–'} sub={map ? `+${counts.today} today · +${counts.week} this week` : building ? 'building map…' : ''} />
        <Stat label="Topics" value={map?.topics.length ?? '–'} sub={topicsBySize[0] ? `biggest: ${topicsBySize[0].label}` : ''} />
        <Stat label="Recalls" value={health?.recalls ?? '–'} sub={health ? `${health.recallsWithHits} with hits · ${pct(health.recallsWithHits, health.recalls)}%` : ''} />
        <Stat label="Mode" value={health?.brainMode || health?.bridgeMode || '–'} sub={health?.brainMode === 'inject' ? 'briefs go into prompts' : health?.brainMode === 'shadow' ? 'logging only' : 'bridge mode: ' + (health?.bridgeMode || 'off')} tone={health?.ok === false ? 'bad' : ''} />
        <Stat label="Last learned" value={health?.lastIngestAt ? ago(health.lastIngestAt) : '–'} sub={srcErr ? `${srcErr} source${srcErr > 1 ? 's' : ''} failing` : sources.length ? 'all sources healthy' : ''} tone={srcErr ? 'bad' : ''} />
      </div>

      {view === 'groups' ? <BrainGroups switcher={switcher} /> : view === 'people' ? <PeopleView switcher={switcher} /> : <>
      <Panel className="br-scene-panel" title={switcher}
        right={<div className="br-tools">
          <form className="br-ask" onSubmit={e => { e.preventDefault(); void doAsk(!health?.qaEnabled); }} role="search">
            <Search size={14} />
            <input value={q} onChange={e => setQ(e.target.value)} placeholder={health?.qaEnabled ? "Ask Brain…" : "Recall memories…"} aria-label="Ask the brain" maxLength={500} />
            {health?.qaEnabled && <Btn className="small primary" type="submit" disabled={asking || q.trim().length < 3}>Ask</Btn>}
            <Btn className="small" type="button" onClick={() => doAsk(true)} disabled={asking || q.trim().length < 3}>Recall</Btn>
          </form>
        </div>}>
        <div ref={sceneRef} className={cx('br-scene', full && 'is-full')}>
          {err && !map ? <Empty icon={<BrainCircuit />}>{err}</Empty>
            : !map ? <div className="q3d q3d-loading">{building ? 'Building the brain map (first time takes a few seconds)…' : 'Waking the brain…'}</div>
              : <BrainExplorer map={map} focus={focus} fire={fire} selected={sel} onSelect={id => {
                  if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
                  setSel(id); setTab('memory');
                  if (window.innerWidth < 1024) document.querySelector('.br-side')?.scrollIntoView({block:'start'});
                }} />}
          {banner && <div className="br-banner" role="status"><Sparkles size={14} /> {banner}</div>}
          {map && <button type="button" className="btn ghost small icon br-full" onClick={toggleFull} aria-label={full ? 'Exit full screen' : 'Full screen'}>{full ? <Minimize2 size={14} /> : <Maximize2 size={14} />}</button>}
        </div>
      </Panel>

      <Panel className="br-side" title={<div className="seg pg-tabs" role="tablist">
        {([['topics', 'Topics'], ['recalls', 'Recalls'], ['ask', 'Results'], ['feeding', 'Sources'], ['memory', 'Memory']] as [Tab, string][]).map(([k, l]) =>
          <button key={k} role="tab" aria-selected={tab === k} className={cx(tab === k && 'on')} onClick={() => setTab(k)}>{l}{k === 'feeding' && srcErr ? <span className="br-bad">!</span> : null}</button>)}
      </div>}>
        <Body className="br-side-body">
          {tab === 'topics' && (map ? <ul className="br-list">
            {topicsBySize.map(t => {
              const kinds = Object.entries(t.kinds).sort((a, b) => b[1] - a[1]).slice(0, 3), proj = Object.entries(t.projects).sort((a, b) => b[1] - a[1])[0];
              return <li key={t.id}><button type="button" className="br-topic" onClick={() => {
                setFocus({ id: t.id, key: Date.now() });
                if (window.innerWidth < 1024) sceneRef.current?.scrollIntoView({block:'start'});
              }}>
                <span className="br-topic-h"><span className="br-dot" style={{ background: topicColor(t.id) }} /><strong>{t.label}</strong><small>{t.size}</small></span>
                <span className="br-bar"><span style={{ width: `${pct(t.size, maxTopic)}%`, background: topicColor(t.id) }} /></span>
                <span className="br-topic-m">{t.region} · {proj?.[0]} · {kinds.map(([k, n]) => `${k} ${n}`).join(' · ')}{t.newest ? ` · newest ${ago(t.newest * 1000)}` : ''}</span>
                {t.words.length > 3 && <span className="br-topic-w">{t.words.join(', ')}</span>}
              </button></li>;
            })}
          </ul> : <p className="muted small">The map is loading.</p>)}

          {tab === 'recalls' && (recalls.length ? <ul className="br-list">
            {recalls.map(r => <li key={r.id} className={cx('br-recall', openRecall === r.id && 'open')}>
              <button type="button" className="br-recall-h" onClick={() => { setOpenRecall(openRecall === r.id ? null : r.id); fireRecall(r); }}>
                <span className="br-recall-top"><Pill tone={r.memories.length ? 'ok' : ''}>{r.memories.length} hit{r.memories.length === 1 ? '' : 's'}</Pill><small>{r.who}{r.project ? ` · ${r.project}` : ''} · {r.at ? ago(r.at) : ''}</small></span>
                <span className="br-recall-t">{r.task}</span>
              </button>
              {openRecall === r.id && <div className="br-recall-b">
                {r.memories.length ? <ul className="br-mems">{r.memories.map(memRow)}</ul> : <p className="muted small">Nothing scored above the relevance threshold.</p>}
                {r.brief && <details><summary>Brief sent to the AI</summary><pre className="br-pre">{r.brief}</pre></details>}
              </div>}
            </li>)}
          </ul> : <Empty icon={<Sparkles />}>No recalls logged yet.</Empty>)}

          {tab === 'ask' && (asking ? <p className="muted small" role="status">Checking evidence…</p>
            : !ask ? <p className="muted small">{health?.qaEnabled && (health.unified
              ? 'Ask searches project memories, team notes and permitted WhatsApp history. '
              : 'Ask answers from project memories. ')}Recall shows matching memories on the map.</p>
            : <div className="br-ask-res">
              <p className="small"><strong>“{ask.q}”</strong> <button type="button" className="btn ghost small icon" aria-label="Clear" onClick={() => { setAsk(null); setQ(''); }}><X size={12} /></button></p>
              {ask.error ? <p className="badc small">{ask.error}</p> : ask.isAnswer ? <>
                {ask.answer ? <>
                  <p className="muted small">{ask.lane === 'unified' ? 'Unified evidence' : ask.lane === 'mcp' ? 'Live check' : 'Brain answer'}
                    {ask.cached && ' · cached'}{ask.sources?.length > 0 && ` · ${ask.sources.length} source${ask.sources.length === 1 ? '' : 's'}`}</p>
                  <div className="br-answer">{ask.answer}</div>
                </> : <p className="muted small">{ask.reason === 'evidence_changed' ? 'Evidence changed. Ask again.'
                  : ask.reason === 'no_allowed_provider' ? 'No permitted answer provider is available.'
                  : 'Brain could not verify an answer. Try Recall to inspect matching memories.'}</p>}
              </> : ask.memories.length ? <ul className="br-mems">{ask.memories.map(memRow)}</ul> : <p className="muted small">Nothing relevant enough (score below the threshold).</p>}
              <ReportEvidence key={ask.q} question={ask.q} />
              {ask.brief && <details open><summary>Brief the AI would get</summary><pre className="br-pre">{ask.brief}</pre></details>}
            </div>)}

          {tab === 'feeding' && <div className="br-feed">
            {health?.ok && <p className="muted small">
              Brain {health.commit?.slice(0, 7) || 'unknown'} · {health.ragV2 ? 'RAG v2' : 'Classic retrieval'} · {health.qaEnabled ? health.unified ? 'Unified answers' : 'Project answers' : 'Recall only'}
              {health.commit && health.commit !== frontend.commit && <span className="badc"> · Brain and dashboard versions differ</span>}
            </p>}
            <Diagnostics health={health} /><ConflictReview /><QualityQueue />
            {health?.llm && <>
              <h5 className="br-h">LLM providers <a href="#providers/providers" className="px-btn">Switch</a></h5>
              <ul className="br-src">
                <li><strong>Read</strong><span>{health.llm.read?.primary ? `${health.llm.read.primary.provider} / ${health.llm.read.primary.model}` : 'default'}</span></li>
                <li><strong>Learn</strong><span>{health.llm.learn?.primary ? `${health.llm.learn.primary.provider} / ${health.llm.learn.primary.model}${health.llm.learn.inherited ? ' (same as read)' : ''}` : 'default'}</span></li>
                <li><strong>Q&amp;A</strong><span>{health.llm.qa?.primary ? `${health.llm.qa.primary.provider} / ${health.llm.qa.primary.model}${health.llm.qa.inherited ? ' (same as read)' : ''}` : 'default'}</span></li>
              </ul>
            </>}
            <h5 className="br-h">Sources {health?.lastIngestAt && <small>last run {ago(health.lastIngestAt)}</small>}</h5>
            <ul className="br-src">{sources.map((s: any) => <li key={s.name} className={cx(s.error && 'bad')}>
              <span className="br-dot" style={{ background: s.error ? '#fb7185' : '#4ade80' }} /><strong>{s.name}</strong>
              <span>{s.error ? <span className="badc">{s.error}</span> : `+${s.added} new`}</span></li>)}</ul>
            <h5 className="br-h">By kind</h5>
            <ul className="br-bars">{Object.entries(counts.kinds).sort((a, b) => b[1] - a[1]).map(([k, n]) => <li key={k}><span>{k}</span><span className="br-bar"><span style={{ width: `${pct(n, map?.memories || 1)}%`, background: KIND_COLOR[k] || KIND_COLOR.other }} /></span><small>{n}</small></li>)}</ul>
            <h5 className="br-h">By project</h5>
            <ul className="br-bars">{Object.entries(counts.projects).sort((a, b) => b[1] - a[1]).map(([p, n]) => <li key={p}><span>{p}</span><span className="br-bar"><span style={{ width: `${pct(n, map?.memories || 1)}%`, background: projectColor(map?.projects.indexOf(p) || 0) }} /></span><small>{n}</small></li>)}</ul>
            <p className="muted small">The brain learns every 15 minutes from bridge tasks and results, Autopilot lessons, git commits, T3 conversations and the configured WhatsApp chats. It also picks facts out of finished T3 threads, and each night out of the chats you switched on (see Automation Studio → Night read). Everything is redacted before it is stored.</p>
          </div>}

          {tab === 'memory' && (!sel ? <div>
              {deleted && <p className="small">Memory deleted. <Btn className="small" onClick={undo} disabled={saving}>Undo</Btn></p>}
              <p className="muted small">Choose a group and open a memory, or select a point on the 3D map.</p>
            </div>
            : !mem ? <p className="muted small">Loading…</p>
              : mem.error ? <p className="badc small">{mem.error}</p>
                : <div className="br-memory">
                  <h4>{mem.title}</h4>
                  <p className="br-meta"><Pill>{mem.kind}</Pill> <Pill>{mem.project}</Pill>{mem.ts ? <small>{new Date(mem.ts).toLocaleString()} · {ago(mem.ts)}</small> : null}</p>
                  {mem.ref && <p className="muted small mono">ref {mem.ref}</p>}
                  <p className="muted small">{mem.passages || 0} indexed passages · {mem.pending ? "Update pending" : "Revision checked on save"}</p>
                  <p className="muted small">Memory ID · {sel}</p>
                  {sel && <Timeline key={sel + mem.revision} id={sel} />}
                  {draft == null ? <pre className="br-pre">{mem.text}</pre>
                    : <textarea className="br-pre br-edit" aria-label="Memory text" value={draft} maxLength={4000} onChange={e => setDraft(e.target.value)} />}
                  <div className="br-actions">
                    {draft == null ? <>
                      <Btn className="small" disabled={mem.text.length > 4000} onClick={() => setDraft(mem.text)}>Edit</Btn>
                      <Btn className="small danger" onClick={forget} disabled={saving}>Forget</Btn>
                      <Btn className="small ghost" onClick={() => setSel(null)}>Close</Btn>
                    </> : <>
                      <Btn className="small primary" onClick={saveEdit} disabled={saving || draft.trim().length < 10}>{saving ? 'Saving…' : 'Save'}</Btn>
                      <Btn className="small ghost" onClick={() => setDraft(null)}>Cancel</Btn>
                    </>}
                  </div>
                </div>)}
        </Body>
      </Panel>
      </>}
    </div>
  );
}
