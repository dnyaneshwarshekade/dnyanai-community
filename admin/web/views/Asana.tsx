'use client';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { CalendarDays, ClipboardList, Columns3, ExternalLink, LayoutGrid, ListTodo, Pin, RefreshCw, Rows3, Search, Sparkles, SquareStack, PanelRight, UserRound, X } from 'lucide-react';
import { api } from '@/lib/api';
import { ago, cx } from '@/lib/format';
import { useAdmin } from '@/components/admin';
import { Btn, Empty, useUi, usePoll } from '@/components/ui';
import { Segmented } from '@/components/Segmented';
import { Calendar, Columns, MiniList, Wall, type Kind, type Rank } from '@/components/wall';
import { HandedOver, Replies, Rows } from '@/components/asanaLists';
import { fieldText, utcDay, shortDay, sortTasks, updateText, type Handed, type Reply, type Task } from '@/lib/asana';

type Detail = Task & {
  notes: string;
  subtaskList: { gid: string; name: string; completed: boolean; due: string | null; url: string }[];
  comments: { text: string; at: string; by: string | null }[];
};
type Triage = {
  summary: string; model: string; runAt: number; stale: boolean; quickWins: string[];
  first: { gid: string; why: string; effort: string; next: string }[]; risks: { gid: string; risk: string }[];
};
type Job = { id: string; kind: 'triage' | 'ask'; status: 'running' | 'done' | 'error'; q?: string; error?: string; result?: any };
type Layout = { design: 'cork' | 'cards' | 'board' | 'list'; lists: boolean; panel: boolean; onlyMe: boolean };
type Side = { handed: Handed[] | null; replies: { items: Reply[]; days: number; missing: number } | null; handedErr: string; repliesErr: string };

const PANES: [string, string][] = [['analysis', 'Analysis'], ['task', 'Task'], ['ask', 'Ask']];
const EXAMPLES = ['What can I close in the next hour?', 'What is blocked on someone else?'];
const face = (Icon: typeof Pin, name: string) => <><Icon size={15} aria-hidden /><b>{name}</b></>;
const DESIGNS: [string, ReactNode, string][] = [['cork', face(Pin, 'Cork'), 'Cork board'], ['cards', face(SquareStack, 'Cards'), 'Pattern cards'], ['board', face(Columns3, 'Board'), 'Columns'], ['list', face(Rows3, 'List'), 'List']];
const SNOOZE: [string, string][] = [['1', 'Tomorrow'], ['3', 'In 3 days'], ['7', 'Next week'], ['date', 'Pick a date']];
const DIALOG: Record<Kind, { title: string; ok: string; said: string }> = {
  done: { title: 'Mark as done in Asana', ok: 'Mark done', said: 'Marked done' },
  reopen: { title: 'Reopen in Asana', ok: 'Reopen', said: 'Reopened' },
  snooze: { title: 'Snooze: move the due date', ok: 'Snooze', said: 'Due date moved' },
  comment: { title: 'Comment in Asana', ok: 'Post comment', said: 'Comment posted' },
};
// a phone keeps its own layout: the list first, no side columns
const isPhone = () => window.innerWidth < 700;
const layoutKey = () => (isPhone() ? 'kw-wall-ui-phone' : 'kw-wall-ui');

const longDay = (d: string) => new Date(d + 'T00:00:00').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
const initialLayout = (): Layout => {
  const wide = window.innerWidth >= 1360;
  const base: Layout = { design: isPhone() ? 'list' : 'cork', lists: wide, panel: wide, onlyMe: false };
  try { return { ...base, ...JSON.parse(localStorage.getItem(layoutKey()) || '{}') }; } catch { return base; }
};

function Tool({ label, text, on, primary, spin, badge, disabled, onClick, children }: {
  label: string; text: string; on?: boolean; primary?: boolean; spin?: boolean; badge?: number; disabled?: boolean; onClick: () => void; children: ReactNode;
}) {
  return <button type="button" className={cx('dw-tool', on && 'on', primary && 'primary', spin && 'spin')} title={label} aria-label={label} aria-pressed={on} disabled={disabled} onClick={onClick}>
    {children}<span>{text}</span>{!!badge && <em>{badge > 99 ? '99+' : badge}</em>}
  </button>;
}

export default function Asana() {
  const { auto } = useAdmin();
  const { act, toast } = useUi();
  const [data, setData] = useState<any>(null);
  const [err, setErr] = useState('');
  const [job, setJob] = useState<Job | null>(null);
  const [pulling, setPulling] = useState(false);
  const [layout, setLayout] = useState<Layout>(initialLayout);
  const [view, setView] = useState('today');
  const [calendar, setCalendar] = useState(false);
  const [arrange, setArrange] = useState(0);
  const [search, setSearch] = useState('');
  const [project, setProject] = useState('');
  const [expanded, setExpanded] = useState('');
  const [sel, setSel] = useState('');
  const [detail, setDetail] = useState<Detail | null>(null);
  const [detailErr, setDetailErr] = useState('');
  const [pane, setPane] = useState('analysis');
  const [question, setQuestion] = useState('');
  const [dialog, setDialog] = useState<{ kind: Kind; task: Task } | null>(null);
  const [text, setText] = useState('');
  const [snooze, setSnooze] = useState('1');
  const [date, setDate] = useState('');
  const [busy, setBusy] = useState(false);
  const [prep, setPrep] = useState<{gid:string; revision:string; project:string; attach:boolean; fields:{id:string; name:string; options:Record<string,string>; value:string; date:boolean}[]} | null>(null);
  const [choices, setChoices] = useState<Record<string,string>>({});
  const [receipt, setReceipt] = useState({gid:'', text:''});
  const prepare = async (gid:string, apply=false) => {
    if (busy) return;
    setBusy(true);
    setReceipt({gid,text:apply ? 'Verifying changes…' : 'Checking project and fields…'});
    try {
      const payload = apply ? {revision:prep?.revision, values:choices} : {};
      const result = await api('/api/asana/action', {method:'POST',body:{action:'prepare',gid,payload}});
      if (!apply) {
        setPrep(result);
        setChoices(Object.fromEntries(result.fields.map((f:{id:string;value:string}) => [f.id,f.value])));
        setReceipt({gid,text:''});
      } else {
        setPrep(null);
        setReceipt({gid,text:`Ready · ${result.project} · ${result.filled} fields updated`});
        await load(true);
        if (wanted.current===gid) await loadDetail(gid);
      }
    } catch (e:any) {
      setPrep(null);
      setReceipt({gid,text:e.message + ' Refresh before retrying.'});
    } finally { setBusy(false); }
  };
  const [side, setSide] = useState<Side>({ handed: null, replies: null, handedErr: '', repliesErr: '' });
  const [draft, setDraft] = useState<string | null>(null);
  const [undo, setUndo] = useState<Task | null>(null);
  const wanted = useRef('');
  const panelBox = useRef<HTMLElement>(null);
  const searchBox = useRef<HTMLInputElement>(null);

  const change = (patch: Partial<Layout>) => setLayout(l => {
    const next = { ...l, ...patch };
    try { localStorage.setItem(layoutKey(), JSON.stringify(isPhone() ? { ...next, panel: false } : next)); } catch {}
    return next;
  });

  const load = useCallback(async (force = false) => {
    try {
      const d = await api(`/api/asana${force ? '?force=1' : ''}`);
      setData(d); setJob(d.job); setErr('');
    } catch (e: any) { setErr(e.message); }
  }, []);
  useEffect(() => { load(); }, [load]);
  usePoll(() => load(), 120_000, auto);
  // slower lists: what I handed over, and replies. Each can fail without hiding my own tasks.
  const onlyMe = layout.onlyMe;
  const loadSide = useCallback(async (force = false) => {
    const q = force ? '?force=1' : '';
    await Promise.all([
      onlyMe ? null : api(`/api/asana/handed${q}`).then(d => setSide(s => ({ ...s, handed: d.tasks, handedErr: '' })), e => setSide(s => ({ ...s, handedErr: e.message }))),
      api(`/api/asana/replies${q}`).then(d => setSide(s => ({ ...s, replies: d, repliesErr: '' })), e => setSide(s => ({ ...s, repliesErr: e.message }))),
    ]);
  }, [onlyMe]);
  useEffect(() => { loadSide(); }, [loadSide]);
  usePoll(() => loadSide(), 300_000, auto);
  const pull = async () => { setPulling(true); await Promise.all([load(true), loadSide(true)]); setPulling(false); };

  const running = job?.status === 'running';
  usePoll(async () => {
    const { job: j } = await api('/api/asana/job');
    setJob(j);
    if (j?.status !== 'running' && j?.kind === 'triage') await load();
  }, 2500, running);

  const loadDetail = useCallback(async (gid: string) => {
    wanted.current = gid;
    setDetail(d => (d?.gid === gid ? d : null)); setDetailErr('');
    try {
      const d = await api(`/api/asana/task?gid=${gid}`);
      if (wanted.current === gid) setDetail(d);
    } catch (e: any) { if (wanted.current === gid) setDetailErr(e.message); }
  }, []);

  const toggle = (gid: string) => {
    if (expanded === gid) { setExpanded(''); return; }
    setExpanded(gid); setSel(gid); loadDetail(gid);
  };
  const openDetails = (gid: string) => {
    if (expanded !== gid) setExpanded(''); // only one task's full text is loaded at a time
    setSel(gid); setPane('task'); change({ panel: true }); loadDetail(gid);
    // stacked layout: the panel is far below the wall, so go to it
    if (window.matchMedia('(min-width: 700px) and (max-width: 1023px)').matches) setTimeout(() => panelBox.current?.scrollIntoView({ behavior: 'smooth' }), 50);
  };

  const start = (path: string, body?: any) => act(async () => {
    const { job: j } = await api(path, { method: 'POST', body: body || {} });
    setJob(j);
  });
  const analyze = () => { setPane('analysis'); change({ panel: true }); setView('today'); start('/api/asana/triage'); };

  const write = async (gid: string, action: string, payload: any, said?: string) => {
    const ok = await act(async () => api('/api/asana/action', { method: 'POST', body: { action, gid, payload } }), said);
    if (!ok) return false;
    await load(true);
    if (wanted.current === gid) await loadDetail(gid);
    loadSide();
    return true;
  };
  const ask = (kind: Kind, task: Task) => { setDialog({ kind, task }); setText(''); setSnooze('1'); setDate(''); };
  const submit = async () => {
    if (!dialog || busy) return;
    const { kind, task } = dialog, note = text.trim();
    setBusy(true);
    let ok = true, posted = false;
    // the comment goes first, so the reason is on the task before it closes or moves
    if (note) ok = posted = await write(task.gid, 'comment', { text: note }, kind === 'comment' ? DIALOG.comment.said : undefined);
    if (ok && kind !== 'comment') {
      const [action, payload] = kind === 'done' ? ['complete', {}] : kind === 'reopen' ? ['reopen', {}]
        : snooze === 'date' ? ['due', { due_on: date }] : ['snooze', { days: Number(snooze) }];
      ok = await write(task.gid, action as string, payload, DIALOG[kind].said);
      if (ok && kind === 'done') setUndo(task);
    }
    setBusy(false);
    if (ok) setDialog(null);
    else if (posted) setText(''); // the comment is already on the task: do not post it twice on retry
  };
  useEffect(() => {
    if (!undo) return;
    const t = setTimeout(() => setUndo(null), 8000);
    return () => clearTimeout(t);
  }, [undo]);

  const byGidRef = useRef(new Map<string, Task>());
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDialog(null); setDraft(null); setCalendar(false); setExpanded('');
        if (isPhone()) setLayout(l => ({ ...l, panel: false }));
        return;
      }
      const el = e.target as HTMLElement;
      if (e.ctrlKey || e.metaKey || e.altKey || el.closest('input,textarea,select')) return;
      if (e.key === '/') { e.preventDefault(); searchBox.current?.focus(); }
      const t = byGidRef.current.get(el.closest<HTMLElement>('[data-gid]')?.dataset.gid || '');
      if (e.key === 'd' && t && !t.completed) { e.preventDefault(); ask('done', t); }
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, []);

  if (!data) {
    return <div className="px-view"><div className="px-bar"><strong>Asana</strong></div>
      {err ? <div className="px-sheet"><Empty>Could not load Asana: {err}<br /><Btn className="small" onClick={() => load(true)}>Try again</Btn></Empty></div> : <Empty>Pinning the wall…</Empty>}
    </div>;
  }

  const today: string = data.today;
  const all: Task[] = [...data.open, ...data.done];
  const byGid = new Map(all.map(t => [t.gid, t]));
  byGidRef.current = byGid;
  // "Only me": my own tasks, and replies only where the task is mine or the comment mentions me
  const handed = onlyMe ? [] : side.handed || [];
  const replies = (side.replies?.items || []).filter(r => !onlyMe || r.mine || r.mentioned);
  const projects = Array.from(new Set([...all, ...handed, ...replies].map(t => t.project).filter(Boolean) as string[])).sort();
  const q = search.trim().toLowerCase();
  const matches = (t: { project: string | null }, words: unknown[]) => (!project || t.project === project) && (!q || words.join(' ').toLowerCase().includes(q));
  const shown = all.filter(t => matches(t, [t.name, t.snippet, t.project, t.parent, t.sprint, t.section, ...Object.values(t.fields)]));
  const shownHanded = handed.filter(t => matches(t, [t.name, t.project, t.assignee, t.section, t.sprint]));
  const shownReplies = replies.filter(r => matches(r, [r.name, r.text, r.by, r.project, r.assignee]));
  const triage: Triage | null = data.triage;
  const fresh = triage && utcDay(new Date(triage.runAt).toISOString()) === today ? triage : null; // yesterday's order is not today's
  const ranks = new Map<string, Rank>(fresh?.first.map((x, i) => [x.gid, { n: i + 1, why: x.why, next: x.next }]));

  const overdue = shown.filter(t => t.bucket === 'overdue');
  const later = [...shown.filter(t => t.bucket === 'upcoming'), ...shown.filter(t => t.bucket === 'nodate')];
  const done = shown.filter(t => t.completed);
  const doneOn = (d: string) => done.filter(t => t.completedAt && utcDay(t.completedAt) === d);
  const day = /^\d/.test(view) ? view : today;
  const other = view === 'replies' || view === 'others';
  // "Today" is what I should be doing: the model's picks in order, what is due, what is late, then what I closed today
  const picks = (fresh?.first.map(x => shown.find(t => t.gid === x.gid && !t.completed)).filter(Boolean) || []) as Task[];
  const dueOn = shown.filter(t => !t.completed && t.due === day);
  const dayTasks = view === 'today'
    ? [...picks, ...dueOn.filter(t => !ranks.has(t.gid)), ...overdue.filter(t => !ranks.has(t.gid)), ...doneOn(today)]
    : [...dueOn, ...doneOn(day).filter(t => !dueOn.includes(t))];
  const wallTasks = view === 'overdue' ? overdue : view === 'later' ? later : view === 'open' ? sortTasks(shown.filter(t => !t.completed), 'due', today) : dayTasks;
  const inTime = dayTasks.filter(t => !t.completed && t.bucket !== 'overdue');
  const dayName = day === today ? 'Today' : shortDay(day);

  const counts = new Map<string, number>();
  for (const t of data.open as Task[]) if (t.due) counts.set(t.due, (counts.get(t.due) || 0) + 1);
  const doneToday = data.done.filter((t: Task) => t.completedAt && utcDay(t.completedAt) === today).length;
  const openCount = shown.filter(t => !t.completed).length;
  const waitingReplies = shownReplies.filter(r => !r.bot).length, withPeople = shownHanded.filter(t => t.assignee && !t.bot).length;

  const empty = q ? <p>No notes match “{search.trim()}”.</p>
    : view === 'today' && !fresh ? <><p>Nothing is due or late.</p><p>Press Analyze and the model pins what I should take first.</p><Btn className="small primary" disabled={running} onClick={analyze}>{running ? 'Analyzing…' : 'Analyze'}</Btn></>
      : <p>No tasks here.</p>;

  const handlers = { onAct: ask, onDetails: openDetails };
  const taskName = (gid: string) => <button className="px-row-btn ac-task" onClick={() => openDetails(gid)} title={byGid.get(gid)?.name}>{byGid.get(gid)?.name}</button>;

  const analysisPane = () => <div className="as-detail" tabIndex={0}>
    {job?.kind === 'triage' && job.status === 'error' && <p className="px-note warn">Analyze failed: {job.error}</p>}
    {!triage ? <>
      <p>The model reads my {data.open.length} open tasks and puts them in the order I should take them. It takes about 20 seconds.</p>
      <div><Btn className="small primary" disabled={running} onClick={analyze}>{running ? 'Analyzing…' : 'Analyze'}</Btn></div>
    </> : <>
      <p className="px-muted">{triage.model.replace('claude-', '')} · {ago(triage.runAt)}</p>
      {!fresh && <p className="px-note warn">This order is from {shortDay(utcDay(new Date(triage.runAt).toISOString()))}, so the wall no longer uses it. Press Analyze for today.</p>}
      {fresh && triage.stale && <p className="px-note warn">My tasks changed since this ranking. Press Analyze to redo it.</p>}
      {triage.summary && <p>{triage.summary}</p>}
      {triage.first.length > 0 && <div className="dw-group"><h4>Take first</h4><ol>{triage.first.map((x, i) => <li key={x.gid}>
        <span className="dw-num">{i + 1}</span><div>{taskName(x.gid)}<small>{x.why}</small></div><b title="Effort">{x.effort}</b>
      </li>)}</ol></div>}
      {triage.quickWins.length > 0 && <div className="dw-group"><h4>Quick wins</h4><ul>{triage.quickWins.map(g => <li key={g}><div>{taskName(g)}</div></li>)}</ul></div>}
      {triage.risks.length > 0 && <div className="dw-group"><h4>At risk</h4><ul>{triage.risks.map(x => <li key={x.gid}><div>{taskName(x.gid)}<small>{x.risk}</small></div></li>)}</ul></div>}
    </>}
  </div>;

  const taskPane = () => {
    const d = detail?.gid === sel ? detail : null;
    const task = d || byGid.get(sel);
    if (!task) return <div className="as-detail"><p className="px-muted">Pick a note to read it and act on it.</p></div>;
    return <div className="as-detail" tabIndex={0}>
      <div>
        <h3>{task.name}</h3>
        <p className="px-muted">{[task.due ? `${task.dueFrom === 'custom' ? 'Custom date' : 'Due'} ${shortDay(task.due)}` : 'No due date', task.project, task.section, task.sprint && `${task.sprint}${(task.sprints || 0) > 1 ? ` (in ${task.sprints} sprints)` : ''}`, task.parent && `under ${task.parent}`, task.createdBy && `added by ${task.createdBy}`, task.modifiedAt && `changed ${ago(task.modifiedAt)}`].filter(Boolean).join(' · ')}</p>
      </div>
      <div className="as-actions">
        {task.completed
          ? <Btn className="small" onClick={() => ask('reopen', task)}>Reopen</Btn>
          : <>
            <Btn className="small primary" disabled={busy} onClick={() => prepare(task.gid)}>Start work</Btn>
            <Btn className="small" onClick={() => ask('done', task)}>Done</Btn>
            <Btn className="small" onClick={() => ask('snooze', task)}>Snooze</Btn>
          </>}
        <Btn className="small" onClick={() => ask('comment', task)}>Comment</Btn>
        {task.url && <a className="btn small" href={task.url} target="_blank" rel="noopener noreferrer">Asana <ExternalLink size={12} /></a>}
      </div>
      {receipt.gid===task.gid && receipt.text && <p role="status">{receipt.text}</p>}
      {prep?.gid===task.gid && !task.completed && <section className="dw-group">
        <h4>{prep.attach ? 'Add to ' : 'Already in '}{prep.project}</h4>
        {prep.attach && <p>Project members may gain access to this task.</p>}
        <p>Review suggested values from the parent task. Existing values stay unchanged.</p>
        {prep.fields.map(f => <label key={f.id} style={{display:'grid',gap:4,marginBottom:10}}>{f.name}
          {f.date ? <input type="date" value={choices[f.id] || ''} onChange={e=>setChoices({...choices,[f.id]:e.target.value})}/> :
          <select value={choices[f.id] || ''} onChange={e=>setChoices({...choices,[f.id]:e.target.value})}>
            <option value="">Choose a value</option>
            {Object.entries(f.options).map(([id,name])=><option key={id} value={id}>{name}</option>)}
          </select>}
        </label>)}
        <div className="as-actions">
          <Btn className="small primary" disabled={busy || prep.fields.some(f=>!choices[f.id])} onClick={()=>prepare(task.gid,true)}>Confirm start</Btn>
          <Btn className="small" disabled={busy} onClick={()=>setPrep(null)}>Cancel</Btn>
        </div>
      </section>}
      {Object.keys(task.fields).length > 0 && <dl className="as-fields">{Object.entries(task.fields).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{fieldText(v)}</dd></div>)}</dl>}
      {detailErr && <p className="px-note warn">Could not load the details: {detailErr}</p>}
      {!d && !detailErr && <p className="px-muted">Loading…</p>}
      {d && <>
        <p className="as-notes">{d.notes || 'No description.'}</p>
        {d.subtaskList.length > 0 && <div><h4>Subtasks</h4><ul className="as-subs">{d.subtaskList.map(s => <li key={s.gid} className={cx(s.completed && 'done')}><a href={s.url} target="_blank" rel="noopener noreferrer">{s.name}</a></li>)}</ul></div>}
        {d.comments.length > 0 && <div><h4>Last comments</h4>{d.comments.map((c, i) => <p key={i} className="as-comment"><b>{c.by || 'Someone'}</b> <small>{ago(c.at)}</small><br />{c.text}</p>)}</div>}
      </>}
    </div>;
  };

  const askPane = () => {
    const last = job?.kind === 'ask' ? job : null;
    const send = (s: string) => { if (s.trim().length >= 3 && !running) start('/api/asana/ask', { q: s }); };
    return <div className="as-detail">
      <div className="pr">
        <textarea rows={2} maxLength={500} placeholder="Ask about my tasks" aria-label="Question about my tasks" value={question} onChange={e => setQuestion(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(question); } }} />
        <div className="pr-foot"><span className="px-muted">Enter to send</span>
          <Btn className="small" disabled={running || question.trim().length < 3} onClick={() => send(question)}>{last?.status === 'running' ? 'Thinking…' : 'Ask'}</Btn>
        </div>
      </div>
      {!last && <div className="as-actions">{EXAMPLES.map(s => <button key={s} className="px-btn" disabled={running} onClick={() => { setQuestion(s); send(s); }}>{s}</button>)}</div>}
      {last && <p className="px-muted">{last.q}</p>}
      {last?.status === 'error' && <p className="px-note warn">{last.error}</p>}
      {last?.status === 'done' && <>
        <p className="as-notes">{last.result.answer}</p>
        {last.result.gids.length > 0 && <ul className="as-refs">{last.result.gids.filter((g: string) => byGid.has(g)).map((g: string) => <li key={g}>{taskName(g)}</li>)}</ul>}
      </>}
    </div>;
  };

  const draftUpdate = () => setDraft(updateText(data.open, data.done, (fresh?.first || []).map(x => byGid.get(x.gid)).filter((t): t is Task => !!t && !t.completed), handed, today));
  const copy = () => navigator.clipboard.writeText(draft || '').then(() => { toast('Update copied', 'ok'); setDraft(null); }, () => toast('Could not copy. Select the text and copy it.', 'bad'));
  const sideList = (err: string, ready: boolean, list: ReactNode) => err && !ready
    ? <div className="as-none"><p>Could not load this list: {err}</p><Btn className="small" onClick={() => loadSide(true)}>Try again</Btn></div>
    : !ready ? <p className="as-none">Reading Asana…</p> : <>{err && <p className="px-note warn">Refresh failed, showing the last list: {err}</p>}{list}</>;
  const analyzing = running && job?.kind === 'triage';

  return (
    <div className="px-view dw">
      <div className="px-bar dw-bar">
        <strong>Asana</strong>
        <label className="dw-search"><Search size={14} aria-hidden />
          <input ref={searchBox} type="search" placeholder="Search tasks…" aria-label="Search tasks" value={search} onChange={e => setSearch(e.target.value)} />
        </label>
        <div className="dw-toolbar">
          <Tool label="Lists" text="Lists" on={layout.lists} badge={overdue.length} onClick={() => change({ lists: !layout.lists })}><ListTodo size={16} /></Tool>
          <Tool label="Calendar of due dates" text="Calendar" on={calendar} onClick={() => setCalendar(v => !v)}><CalendarDays size={16} /></Tool>
          <Tool label="Ask the model what to take first" text={analyzing ? 'Analyzing…' : 'Analyze'} primary spin={analyzing} disabled={running} onClick={analyze}><Sparkles size={16} /></Tool>
          <Tool label={err ? `Refresh failed: ${err}` : `Pull from Asana (pulled ${ago(data.fetchedAt)})`} text="Pull Asana" spin={pulling} disabled={pulling} onClick={pull}><RefreshCw size={16} /></Tool>
          <Tool label="Write an update from my tasks" text="Update" onClick={draftUpdate}><ClipboardList size={16} /></Tool>
          {!other && (layout.design === 'cork' || layout.design === 'cards') && <Tool label="Arrange the notes in a grid" text="Arrange" onClick={() => setArrange(n => n + 1)}><LayoutGrid size={16} /></Tool>}
          <Tool label="Analysis, task and ask panel" text="Panel" on={layout.panel} onClick={() => change({ panel: !layout.panel })}><PanelRight size={16} /></Tool>
          <Segmented className="dw-designs" label="Layout" value={layout.design} options={DESIGNS} onChange={v => { change({ design: v as Layout['design'] }); if (other) setView('today'); }} />
        </div>
      </div>

      <div className="dw-sub">
        <div className="dw-pills" role="group" aria-label="Which tasks">
          {([['today', 'Today'], ['overdue', `Overdue (${overdue.length})`], ['later', `Later (${later.length})`], ['open', `All open (${openCount})`], ['replies', `Replies${side.replies ? ` (${waitingReplies})` : ''}`], ...(onlyMe ? [] : [['others', `With others${side.handed ? ` (${withPeople})` : ''}`]])] as [string, string][]).map(([k, label]) =>
            <button key={k} className={cx(view === k && 'on')} aria-pressed={view === k} onClick={() => setView(k)}>{label}</button>)}
          {day !== today && <button className="on" aria-pressed onClick={() => setView('today')}>{shortDay(day)} <X size={11} /></button>}
        </div>
        <button type="button" className={cx('dw-me', onlyMe && 'on')} aria-pressed={onlyMe} title="Only my own tasks, and only replies that are on my tasks or mention me"
          onClick={() => { change({ onlyMe: !onlyMe }); if (view === 'others') setView('today'); }}><UserRound size={13} aria-hidden />Only me</button>
        <select className="dw-project" aria-label="Project" value={project} onChange={e => setProject(e.target.value)}>
          <option value="">All projects</option>
          {projects.map(p => <option key={p} value={p}>{p}</option>)}
        </select>
        <div className={cx('dw-stats', err && 'failed')}>
          <b className={cx(err && 'late')} title={err}>{err ? 'Refresh failed' : `${longDay(day)}${day === today ? ' · today' : ''}`}</b>
          <span>{doneToday} done today, {data.done.length} in 7 days</span>
        </div>
      </div>

      <div className={cx('dw-main', layout.lists && 'with-lists', layout.panel && 'with-panel')}>
        {layout.lists && <aside className="dw-lists" aria-label="Lists">
          <header><span>Lists</span><button onClick={() => change({ lists: false })}>Collapse ‹</button></header>
          <MiniList title="Overdue" tasks={overdue} today={today} selected={sel} {...handlers} />
          <MiniList title={dayName} tasks={inTime} today={today} selected={sel} {...handlers} />
          <MiniList title="Later" tasks={later} today={today} selected={sel} {...handlers} />
        </aside>}

        <div className={cx('dw-frame', other ? 'list' : layout.design)}>
          {undo && <div className="dw-undo"><span>Marked “{undo.name}” done.</span><button onClick={() => { const t = undo; setUndo(null); write(t.gid, 'reopen', {}, 'Reopened'); }}>Undo</button></div>}
          {calendar && <Calendar selected={day} today={today} counts={counts} onPick={d => { setView(d === today ? 'today' : d); setCalendar(false); }} />}
          {view === 'replies' ? sideList(side.repliesErr, !!side.replies, <Replies items={shownReplies} days={side.replies?.days || 7} missing={side.replies?.missing || 0} onDetails={openDetails}
            onReply={r => { const t = byGid.get(r.gid); if (t) ask('comment', t); else openDetails(r.gid); }} />)
            : view === 'others' ? sideList(side.handedErr, !!side.handed, <HandedOver tasks={shownHanded} today={today} filtered={!!(q || project)} />)
            : layout.design === 'list' ? <Rows key={view} tasks={wallTasks} today={today} ranks={ranks} ordered={view === 'today' && picks.length > 0} selected={sel} empty={empty} {...handlers} />
            : layout.design === 'board'
            ? <Columns today={today} {...handlers} columns={[
              { title: 'Overdue', tone: 'late', tasks: overdue },
              { title: dayName, tasks: inTime },
              { title: 'Later', tasks: later },
              { title: 'Done', tone: 'fine', tasks: done },
            ]} />
            : <Wall tasks={wallTasks} cards={layout.design === 'cards'} view={view} today={today} ranks={ranks} openGid={expanded}
              notes={detail?.gid === expanded ? detail.notes : detailErr ? byGid.get(expanded)?.snippet ?? '' : null} arrange={arrange} empty={empty} onToggle={toggle} {...handlers} />}
        </div>

        {layout.panel && <aside className="dw-panel" ref={panelBox} aria-label="Asana analysis">
          <header><span>Asana analysis</span><button onClick={() => change({ panel: false })}>Collapse ›</button></header>
          <Segmented className="dw-panes" label="Side panel" value={pane} options={PANES} onChange={setPane} />
          {pane === 'analysis' ? analysisPane() : pane === 'task' ? taskPane() : askPane()}
        </aside>}
      </div>

      {draft !== null && <div className="modal" role="dialog" aria-modal="true" aria-label="Update from my tasks" onClick={e => { if (e.target === e.currentTarget) setDraft(null); }}>
        <form className="modal-card dw-dialog" onSubmit={e => { e.preventDefault(); copy(); }}>
          <div className="modal-head"><h3>Update from my tasks</h3><button type="button" className="btn ghost icon small" aria-label="Close" onClick={() => setDraft(null)}><X size={16} /></button></div>
          <div className="modal-body"><textarea rows={16} autoFocus aria-label="Update text" value={draft} onChange={e => setDraft(e.target.value)} />
            <p className="px-muted">Edit it if needed. Nothing is posted.</p></div>
          <div className="modal-foot"><button type="button" className="btn" onClick={() => setDraft(null)}>Cancel</button><button type="submit" className="btn primary">Copy</button></div>
        </form>
      </div>}

      {dialog && <div className="modal" role="dialog" aria-modal="true" aria-label={DIALOG[dialog.kind].title} onClick={e => { if (e.target === e.currentTarget) setDialog(null); }}>
        <form className="modal-card dw-dialog" onSubmit={e => { e.preventDefault(); submit(); }}>
          <div className="modal-head"><h3>{DIALOG[dialog.kind].title}</h3><button type="button" className="btn ghost icon small" aria-label="Close" onClick={() => setDialog(null)}><X size={16} /></button></div>
          <div className="modal-body">
            <p><b>{dialog.task.name}</b></p>
            {dialog.kind === 'snooze' && <div className="dw-pills">
              {SNOOZE.map(([k, label]) => <button type="button" key={k} className={cx(snooze === k && 'on')} aria-pressed={snooze === k} onClick={() => setSnooze(k)}>{label}</button>)}
              {snooze === 'date' && <input type="date" className="as-date" aria-label="New due date" min={today} value={date} onChange={e => setDate(e.target.value)} />}
            </div>}
            {dialog.kind === 'snooze' && dialog.task.dueFrom === 'custom' && <p className="px-muted">This task has no due date, only a custom date ({shortDay(dialog.task.due!)}). Snooze sets the due date and leaves the custom date as it is.</p>}
            <textarea rows={3} maxLength={2000} autoFocus aria-label="Comment" value={text} onChange={e => setText(e.target.value)}
              placeholder={dialog.kind === 'comment' ? 'Comment on this task' : 'Add a comment (optional)'} />
            <p className="px-muted">Others on the task will see this. Comments are posted under my name.</p>
          </div>
          <div className="modal-foot">
            <button type="button" className="btn" onClick={() => setDialog(null)}>Cancel</button>
            <button type="submit" className="btn primary" disabled={busy || (dialog.kind === 'comment' && !text.trim()) || (dialog.kind === 'snooze' && snooze === 'date' && !date)}>{busy ? 'Saving…' : DIALOG[dialog.kind].ok}</button>
          </div>
        </form>
      </div>}
    </div>
  );
}
