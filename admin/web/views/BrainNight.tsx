'use client';
// Dnyanbrain "Night read" and "People & clients": what the brain read overnight (WhatsApp chats and T3 threads),
// what it learned and retired, which chats it may read, and a card for everyone it knows. See docs/brain-smarter-poc-poa.md
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ArrowRight, BrainCircuit, MessageCircle, MoonStar, RotateCcw, Search, SquareTerminal, Users } from 'lucide-react';
import { api } from '@/lib/api';
import { ago, cx } from '@/lib/format';
import { Body, Btn, Empty, Panel, Pill, Switch, usePoll } from '@/components/ui';
import { KIND_COLOR } from '@/components/Brain3D';

export type BrainView = 'map' | 'people' | 'groups';
export const ViewSwitch = ({ view, onView }: { view: BrainView; onView: (v: BrainView) => void }) => (
  <div className="seg pg-tabs" role="tablist" aria-label="Dnyanbrain views">
    {([['map', 'Brain map'], ['groups', 'WhatsApp'], ['people', 'People & clients']] as [BrainView, string][]).map(([k, l]) =>
      <button key={k} role="tab" aria-selected={view === k} className={cx(view === k && 'on')} onClick={() => onView(k)}>{l}</button>)}
  </div>
);

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const took = (r: any) => { const s = Math.max(0, Math.round((Date.parse(r.finishedAt) - Date.parse(r.startedAt)) / 1000)); return s < 90 ? `${s}s` : `${Math.round(s / 60)} min`; };
const TRIGGER: Record<string, string> = { schedule: 'nightly', manual: 'run by you', taught: 'after you taught it' };

const many = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const BAR = 76; // px: the tallest day
const dayName = (day: string) => new Date(day + 'T00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

// the two things a read learns from, flowing into the brain
type ThreadIndex = {
  indexedThreads: number;
  indexedRequests: number;
  indexedPassages: number;
  conversationFailures: number;
};

function Flow({ run, memories, index }: { run: any; memories?: number; index?: ThreadIndex }) {
  const messages = run.chats.reduce((s: number, c: any) => s + c.messages, 0);
  const threads: any[] | undefined = run.threads;
  const turns = (threads || []).reduce((s, t) => s + t.turns, 0);
  const fromThreads = run.learned.filter((m: any) => m.thread).length;
  return <div className="bn-flow" role="group" aria-label="Selected read and current memory index">
    <div className="bn-sources">
      <div className="bn-source wa"><MessageCircle size={18} aria-hidden />
        <div><strong>WhatsApp</strong><small>{many(messages, 'message')} from {many(run.chats.length, 'chat')}</small></div>
        <b>+{run.learned.length - fromThreads}</b>
      </div>
      <div className="bn-source t3"><SquareTerminal size={18} aria-hidden />
        <div>
          <strong>T3 threads{index?.indexedPassages != null ? ' · live index' : ''}</strong>
          {index?.indexedPassages != null && <small>{many(index.indexedThreads, 'thread')} · {many(index.indexedRequests, 'request')}</small>}
          <small>{threads?.length
            ? `Selected read · ${many(threads.length, 'thread')} · ${many(turns, 'request')} · ${many(fromThreads, 'new fact')}`
            : threads ? 'No new T3 facts in this read' : 'T3 extraction was not part of this read'}</small>
          {!!index?.conversationFailures && <small className="badc">{many(index.conversationFailures, 'thread')} awaiting retry</small>}
        </div>
        {index?.indexedPassages != null && <span className="bn-index-count">
          <b>{index.indexedPassages.toLocaleString()}</b><small>passages</small>
        </span>}
      </div>
    </div>
    <ArrowRight className="bn-arrow" size={22} aria-hidden />
    <div className="bn-brain"><BrainCircuit size={22} aria-hidden /><b>{memories?.toLocaleString() ?? '–'}</b><small>memories in the brain</small></div>
  </div>;
}

function LearnedChart({ days }: { days: { day: string; chats: number; threads: number }[] }) {
  const [at, setAt] = useState<string | null>(null);
  const max = Math.max(1, ...days.map(d => d.chats + d.threads));
  const hit = days.find(d => d.day === at);
  const sum = (k: 'chats' | 'threads') => days.reduce((s, d) => s + d[k], 0);
  return <section>
    <h5 className="br-h">Learned per day <small>last {days.length} days, by the day it happened</small></h5>
    <div className="bn-legend">
      <span><i className="wa" />WhatsApp {hit ? hit.chats : sum('chats')}</span>
      <span><i className="t3" />T3 facts {hit ? hit.threads : sum('threads')}</span>
      <span className="muted" aria-live="polite">{hit ? dayName(hit.day) : 'total · point at a day'}</span>
    </div>
    <div className="bn-bars" onMouseLeave={() => setAt(null)}>
      {days.map(d => <button key={d.day} type="button" className={cx('bn-col', at === d.day && 'on')} onMouseEnter={() => setAt(d.day)} onFocus={() => setAt(d.day)} onClick={() => setAt(d.day)}
        aria-label={`${dayName(d.day)}: ${d.chats} from WhatsApp, ${d.threads} from T3 threads`}>
        <span className="bn-stack">
          {d.threads > 0 && <span className="t3" style={{ height: Math.max(2, Math.round((d.threads / max) * BAR)) }} />}
          {d.chats > 0 && <span className="wa" style={{ height: Math.max(2, Math.round((d.chats / max) * BAR)) }} />}
        </span>
        <small>{Number(d.day.slice(8))}</small>
      </button>)}
    </div>
    <details className="bn-numbers"><summary>Show numbers</summary>
      <table><thead><tr><th>Day</th><th>WhatsApp</th><th>T3 facts</th></tr></thead>
        <tbody>{[...days].reverse().map(d => <tr key={d.day}><td>{dayName(d.day)}</td><td>{d.chats}</td><td>{d.threads}</td></tr>)}</tbody></table>
    </details>
  </section>;
}

export function NightView({ switcher, memories }: { switcher: ReactNode; memories?: number }) {
  const [data, setData] = useState<any>(null);
  const [err, setErr] = useState('');
  const [pick, setPick] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [thread, setThread] = useState<string | null>(null);
  const [text, setText] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try { setData(await api('/api/brain/night')); setErr(''); } catch (e: any) { setErr(e.message); }
  }, []);
  useEffect(() => { load(); }, [load]);
  usePoll(load, data?.running ? 3000 : 20_000, true);

  const act = async (path: string, body?: any) => {
    setBusy(true);
    try { await api(path, { method: 'POST', body }); await load(); } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };
  const readSel = data?.llm?.read?.primary;
  const learnSel = data?.llm?.learn?.primary;
  const readTarget = readSel ? `${readSel.provider} / ${readSel.model}` : 'your configured Brain Read LLM';
  const learnTarget = learnSel ? `${learnSel.provider} / ${learnSel.model}` : readTarget;
  const toggle = (c: any, on: boolean) => {
    if (on && !c.own && !window.confirm(`Read “${c.name}” every night?\n\nIts new messages will be sent to ${readTarget} to pick out facts.`)) return;
    act('/api/brain/night/chats', { jid: c.jid, on });
  };
  const show = (id: string) => {
    setOpen(open === id ? null : id);
    if (!text[id]) api('/api/brain/memory?id=' + encodeURIComponent(id)).then(m => setText(t => ({ ...t, [id]: m.text })))
      .catch(() => setText(t => ({ ...t, [id]: 'This memory is no longer in the brain.' })));
  };

  const runs: any[] = data?.runs || [];
  const run = runs.find(r => r.id === pick) || runs[0];
  const running = data?.running;
  const threads: any[] = run?.threads || [];
  const most = Math.max(1, ...threads.map(t => t.memories.length));
  const fromChats: any[] = (run?.learned || []).filter((m: any) => !m.thread);
  const learnedRow = (m: any) => <li key={m.id}>
    <button type="button" className="br-mem" onClick={() => show(m.id)} aria-expanded={open === m.id}>
      <span className="br-dot" style={{ background: KIND_COLOR[m.kind] || KIND_COLOR.other }} /><span className="br-mem-t">{m.title}</span>{m.chat && <small className="bn-src">{m.chat}</small>}
    </button>
    {open === m.id && <pre className="br-pre">{text[m.id] || 'Loading…'}</pre>}
  </li>;

  return <>
    <Panel className="br-scene-panel" title={switcher}
      right={<Btn className="small primary" onClick={() => act('/api/brain/night/run')} disabled={busy || !!running || !data?.enabled}>{running ? 'Reading…' : 'Read now'}</Btn>}>
      <Body className="bn-body">
        {err && <p className="badc small" role="alert">{err}</p>}
        {running ? <div className="bn-live" role="status">
          <strong>{running.step}</strong>{running.detail ? ` · ${running.detail}` : ''}{running.total ? ` (${Math.min(running.done + 1, running.total)} of ${running.total})` : ''} · {running.learned} learned so far
          <span className="br-bar"><span style={{ width: `${running.total ? Math.round(((running.done + 0.5) / running.total) * 100) : 8}%`, background: 'rgb(var(--brand))' }} /></span>
        </div> : data && <p className="muted small bn-when">
          {data.enabled ? <>Reads your WhatsApp chats and T3 threads every night at <strong>{data.at}</strong>.</> : 'The night read is switched off in the config.'}
          {run ? <> Last read {ago(run.finishedAt)}.</> : null}
          {data.llm && <> · Read: <strong>{readTarget}</strong> · Learn: <strong>{learnTarget}</strong> <a href="#providers/providers/brainRead" className="px-btn">Switch provider</a></>}
        </p>}

        {data?.threads && <LearnedChart days={data.threads.days} />}

        {!data ? <p className="muted small">Loading…</p> : !run ? <Empty icon={<MoonStar />}>No night read yet. Press “Read now” to do the first one.</Empty> : <>
          <div className="bn-runs" role="listbox" aria-label="Past reads">
            {runs.map(r => <button key={r.id} role="option" aria-selected={r.id === run.id} className={cx('bn-chip', r.id === run.id && 'on', r.state !== 'success' && 'bad')} onClick={() => { setPick(r.id); setOpen(null); setThread(null); }}>
              <strong>{when(r.startedAt)}</strong><small>+{r.learned.length} learned{r.retired.length ? ` · ${r.retired.length} retired` : ''}</small>
            </button>)}
          </div>
          {run.trigger !== 'taught' && <Flow run={run} memories={memories} index={data.threads} />}
          <div className="bn-tiles">
            <div><b>{run.learned.length}</b><span>things learned</span></div>
            <div><b>{run.retired.length}</b><span>outdated retired</span></div>
            <div><b>{run.profiles.length}</b><span>profiles updated</span></div>
          </div>
          <p className="muted small">
            {TRIGGER[run.trigger] || run.trigger} · took {took(run)} · {(run.llmCalls ?? run.claudeCalls ?? 0)} LLM call{(run.llmCalls ?? run.claudeCalls ?? 0) === 1 ? '' : 's'}
            {run.llmUsed && Object.keys(run.llmUsed).length > 0 && <> ({Object.entries(run.llmUsed).map(([k, v]) => `${k} ×${v}`).join(', ')})</>}
          </p>
          {run.errors.map((e: string) => <p key={e} className="badc small">{e}</p>)}

          {threads.length > 0 && <><h5 className="br-h">T3 threads read <small>tap one to see what it took from it</small></h5>
            <ul className="bn-threads">{threads.map(t => <li key={t.id}>
              <button type="button" className="bn-thread" onClick={() => { setThread(thread === t.id ? null : t.id); setOpen(null); }} aria-expanded={thread === t.id} disabled={!t.memories.length}>
                <span className="bn-thread-t">{t.title}</span>
                <b>{t.memories.length ? `+${t.memories.length}` : 'nothing to keep'}</b>
                <small>{t.project} · {many(t.turns, 'request')}</small>
                <span className="br-bar"><span className="t3" style={{ width: `${(t.memories.length / most) * 100}%` }} /></span>
              </button>
              {thread === t.id && <ul className="br-mems">{t.memories.map(learnedRow)}</ul>}
            </li>)}</ul></>}

          {run.chats.length > 0 && <><h5 className="br-h">Chats read</h5>
            <ul className="bn-rows">{run.chats.map((c: any) => <li key={c.jid}>
              <span>{c.name}</span>
              <small className={cx(c.error && 'badc')}>{c.error ? 'failed, will retry' : c.note ? `${c.messages} new · ${c.note}` : `${c.messages} messages → ${c.learned} learned`}</small>
            </li>)}</ul></>}

          {fromChats.length > 0 && <><h5 className="br-h">{run.trigger === 'taught' ? 'You taught it' : 'Learned from WhatsApp'} <small>tap to read</small></h5>
            <ul className="br-mems">{fromChats.map(learnedRow)}</ul></>}

          {run.retired.length > 0 && <><h5 className="br-h">Retired as outdated <small>the bot no longer sees these</small></h5>
            <ul className="bn-retired">{run.retired.map((r: any) => <li key={r.id}>
              <div>
                <s>{r.title}</s>
                <small>{r.reason === 'duplicate' ? 'Same as' : 'Replaced by'}: {r.byTitle}</small>
                {r.why && <small className="muted">{r.why}</small>}
              </div>
              {r.restored ? <Pill tone="ok">restored</Pill> : <Btn className="small ghost" onClick={() => act('/api/brain/restore', { id: r.id })} disabled={busy}><RotateCcw size={12} /> Restore</Btn>}
            </li>)}</ul></>}

          {run.profiles.length > 0 && <><h5 className="br-h">Profiles updated</h5>
            <div className="bn-pills">{run.profiles.map((p: any) => <Pill key={p.id}>{p.name}{p.open ? ` · ${p.open} pending` : ''}</Pill>)}</div></>}
        </>}
      </Body>
    </Panel>

    <Panel className="br-side" title={<h2 className="br-title">What it reads</h2>} right={data && <Pill>{many(data.chats.filter((c: any) => c.on).length, 'chat')} on</Pill>}>
      <Body className="br-side-body">
        {data?.threads && <>
          <h5 className="br-h">T3 threads</h5>
          <div className="bn-t3"><SquareTerminal size={16} aria-hidden />
            <div>
              {data.threads.indexedThreads != null && <span>{many(data.threads.indexedThreads, 'thread')} searchable · {many(data.threads.indexedPassages, 'passage')}</span>}
              <small>{many(data.threads.read, 'thread')} processed for facts · {many(data.threads.total.threads, 'fact')} kept</small>
              <small>{data.threads.pending ? `${data.threads.pending} awaiting extraction · ` : ''}checked every 15 minutes, summed up each night</small></div>
          </div>
          <h5 className="br-h">WhatsApp chats</h5>
        </>}
        <p className="muted small">New messages in chats that are on are sent to {readTarget} each night. Only enable groups you have permission to process.</p>
        <ul className="bn-chats">{(data?.chats || []).map((c: any) => <li key={c.jid} className={cx(c.on && 'on')}>
          <div><span>{c.name}</span><small>{c.last24h} message{c.last24h === 1 ? '' : 's'} in 24 h{c.own ? ' · your chat' : ''}{c.readTo ? ` · read up to ${ago(c.readTo)}` : ''}</small></div>
          <Switch checked={c.on} onChange={v => toggle(c, v)} label={<span className="sr-only">Read {c.name} at night</span>} />
        </li>)}</ul>
      </Body>
    </Panel>
  </>;
}

export function PeopleView({ switcher }: { switcher: ReactNode }) {
  const [list, setList] = useState<any[] | null>(null);
  const [err, setErr] = useState('');
  const [q, setQ] = useState('');
  const load = useCallback(async () => {
    try { setList((await api('/api/brain/profiles')).profiles); setErr(''); } catch (e: any) { setErr(e.message); }
  }, []);
  useEffect(() => { load(); }, [load]);
  usePoll(load, 30_000, true);

  const shown = useMemo(() => (list || []).filter(p => !q.trim() || `${p.name} ${p.summary} ${p.open.join(' ')}`.toLowerCase().includes(q.trim().toLowerCase())), [list, q]);
  const pending = shown.flatMap(p => p.open.map((item: string) => ({ name: p.name, item })));

  return <>
    <Panel className="br-scene-panel" title={switcher}
      right={<div className="br-ask bn-find" role="search"><Search size={14} /><input value={q} onChange={e => setQ(e.target.value)} placeholder="Find a person or client…" aria-label="Find a person or client" /></div>}>
      <Body className="bn-body">
        {err && <p className="badc small" role="alert">{err}</p>}
        {!list ? <p className="muted small">Loading…</p> : !shown.length ? <Empty icon={<Users />}>{list.length ? 'Nobody matches.' : 'Profiles appear after a night read.'}</Empty>
          : <div className="bn-cards">{shown.map(p => <article key={p.id} className="bn-card">
            <header><strong>{p.name}</strong><Pill dot={false}>{p.type}</Pill></header>
            <p>{p.summary}</p>
            {p.open.length > 0 && <ul>{p.open.map((o: string) => <li key={o}>{o}</li>)}</ul>}
            <small className="muted">updated {ago(p.updatedAt)}</small>
          </article>)}</div>}
      </Body>
    </Panel>
    <Panel className="br-side" title={<h2 className="br-title">Still pending</h2>} right={<Pill>{pending.length}</Pill>}>
      <Body className="br-side-body">
        {pending.length ? <ul className="bn-pending">{pending.map(x => <li key={x.name + x.item}><span>{x.item}</span><small>{x.name}</small></li>)}</ul>
          : <p className="muted small">Nothing pending.</p>}
      </Body>
    </Panel>
  </>;
}
