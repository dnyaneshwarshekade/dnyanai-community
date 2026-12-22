'use client';
import { ReactNode, RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, AtSign, Check, ChevronRight, Inbox, LockKeyhole, MessageCircle, Search, ShieldCheck, Users, X } from 'lucide-react';
import { api } from '@/lib/api';
import { Empty, Pill, usePoll } from '@/components/ui';
import { AutopilotPage, Metrics } from './AutopilotLayout';
import styles from './GroupAssessments.module.css';

type Trigger = { kind: 'Checking' | 'Mention'; time: number; text: string };
type Run = {
  ref: string; group: string; status: string; created: number; updated: number;
  author?: string; text?: string; time?: number; triggers?: Trigger[]; quoted?: string;
  topic?: string; report?: string; model?: string;
  analysis?: 'llm' | 'fallback'; failure?: string; scheduled?: boolean; durationMs?: number;
  receipt?: string; memoryCount?: number; attempts?: {provider:string; model:string; outcome:string; ms:number}[];
};
type Snapshot = { mode: string; available: boolean; verified: boolean; groups: string[]; runs: Run[] };
const clock = (ts: number) => new Date(ts * 1000).toLocaleString('en-GB', {
  timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
});
const attention = (r: Run) => r.topic === 'Needs context' || r.analysis === 'fallback' ||
  ['failed', 'owner unverified', 'unconfirmed', 'scope unavailable', 'daily limit', 'quiet hours', 'held', 'rate limited'].includes(r.status);
const labels: Record<string,string> = {
  sent:'Sent to Self', shadow:'Preview only', simulated:'Simulated', unconfirmed:'Delivery unconfirmed',
  removed:'Source unavailable', checking:'Checking', queued:'Queued', failed:'Failed',
};
const triggerName = (run: Run) => run.triggers?.map(t => t.kind).join(' + ');
function Delivery({run}: {run: Run}) {
  return <Pill tone={run.status === 'sent' ? 'ok' : run.status === 'failed' ? 'bad' : attention(run) ? 'warn' : 'info'}>
    {labels[run.status] || run.status}
  </Pill>;
}

function MessageTime({at, sent}: {at: number; sent?: boolean}) {
  const date = new Date(at * 1000);
  return <time title={clock(at) + ' IST'}>{date.toLocaleTimeString('en-GB', {
    timeZone:'Asia/Kolkata', hour:'2-digit', minute:'2-digit',
  })}{sent && <Check size={14} aria-label="Sent"/>}</time>;
}

function Conversation({run, back, backRef}: {run: Run; back: () => void; backRef: RefObject<HTMLButtonElement>}) {
  const reply = run.triggers?.find(t => t.kind === 'Checking');
  return <article className={styles.detail} aria-label="Assessment details" aria-live="polite">
    <div className={styles.detailHead}>
      <button ref={backRef} className={styles.back} onClick={back}><ArrowLeft size={16}/> All results</button>
      <div><h3>{run.topic || 'Assessment'}</h3><small>#{run.ref} · {clock(run.created)} IST</small></div>
      <Delivery run={run}/>
    </div>
    {!run.report ? <Empty>{run.status === 'removed' ? 'Message unavailable or withdrawn.' : 'No report available.'}</Empty> :
      <div className={styles.thread}>
        <section aria-label="WhatsApp group">
          <header><span className={styles.avatar}><Users size={17}/></span>
            <div><b>{run.group}</b><small>WhatsApp group</small></div>
            <span className={styles.trigger}>{triggerName(run)}</span>
          </header>
          <div className={styles.incoming}>
            <b>{run.author}</b>
            {run.quoted && <blockquote>{run.quoted}</blockquote>}
            {run.text}
            <MessageTime at={run.time || run.created}/>
          </div>
          {reply && <div className={styles.outgoing}>
            <blockquote><b>{run.author}</b>{run.text}</blockquote>{reply.text}
            <MessageTime at={reply.time}/>
          </div>}
        </section>
        <section aria-label="Self chat">
          <div className={styles.privateLabel}><LockKeyhole size={13}/>
            WhatsApp Self · {run.status === 'sent' ? 'Private report' : 'Report preview'}
          </div>
          <div className={styles.outgoing}>{run.report}<MessageTime at={run.updated} sent={run.status === 'sent'}/></div>
        </section>
        {run.status === 'unconfirmed' && <p className="pilot-notice" role="alert">Check Self before retrying. No automatic resend.</p>}
        {run.analysis && <div className={styles.trace}>
          <div>
            <Pill tone={run.analysis === 'llm' ? 'ok' : 'warn'}>{run.analysis === 'llm' ? 'LLM assessment' : 'Fixed checks only'}</Pill>
            {run.scheduled && <span>Scheduled</span>}
            {run.failure && <span>{run.failure}</span>}
            {run.durationMs != null && <span>{(run.durationMs / 1000).toFixed(1)} s</span>}
            {run.memoryCount != null && <span>{run.memoryCount} group notes</span>}
            {run.receipt && <span>WhatsApp receipt …{run.receipt}</span>}
          </div>
          {!!run.attempts?.length && <details>
            <summary>Model attempts ({run.attempts.length})</summary>
            {run.attempts.map((a,i) => <div key={i}>
              <span>{a.provider} · {a.model}</span><span>{a.outcome} · {(a.ms/1000).toFixed(1)} s</span>
            </div>)}
          </details>}
        </div>}
        <footer><ShieldCheck size={16}/>Detailed readings stay in Self. No reply is sent to the group.</footer>
      </div>}
  </article>;
}

const matches = (r: Run, filter: string) => {
  if (filter === 'All') return true;
  if (filter === 'Needs review') return attention(r);
  if (filter === 'Sent to Self') return r.status === 'sent';
  if (filter === 'Unconfirmed') return r.status === 'unconfirmed';
  return r.triggers?.some(t => t.kind === filter);
};

export default function GroupAssessments({auto, switcher}: {auto: boolean; switcher: ReactNode}) {
  const [data,setData] = useState<Snapshot|null>(null);
  const [error,setError] = useState(false);
  const [filter,setFilter] = useState('All');
  const [group,setGroup] = useState('');
  const [query,setQuery] = useState('');
  const [ref,setRef] = useState('');
  const backButton = useRef<HTMLButtonElement>(null);
  const lastResult = useRef<HTMLButtonElement|null>(null);
  const version = useRef(0);
  const load = useCallback(async () => {
    const id = ++version.current;
    try {
      const result = await api<Snapshot>('/api/autopilot/assessments');
      if (id === version.current) { setData(result); setError(false); }
    } catch { if (id === version.current) { setData(null); setError(true); } }
  },[]);
  useEffect(() => { load(); return () => { version.current++; }; },[load]);
  usePoll(load,15000,auto);
  const groups = data?.available ? data.groups : [];
  const runs = data?.available ? data.runs : [];
  const groupValue = groups.includes(group) ? group : '';
  const term = query.trim().toLowerCase();
  const results = runs.filter(r => (!groupValue || groupValue === r.group) &&
    [r.group, r.author, r.text, r.topic, '#'+r.ref].join(' ').toLowerCase().includes(term));
  const visible = results.filter(r => matches(r, filter));
  const selected = visible.find(r => r.ref === ref) || visible[0];
  // On narrow screens the detail replaces the list. Keep the reading position
  // and keyboard focus with the user's selection in both directions.
  useEffect(() => {
    if (!ref) return;
    const back = backButton.current;
    if (back?.getClientRects().length) {
      back.focus({preventScroll:true});
      back.scrollIntoView({block:'start'});
    }
  }, [ref]);
  const showResults = () => {
    setRef('');
    requestAnimationFrame(() => lastResult.current?.focus());
  };
  const apply = (value: string) => { setFilter(value); setRef(''); };
  const clear = () => { apply('All'); setQuery(''); setGroup(''); };
  const active = data?.mode === 'self' && data.verified;
  return <AutopilotPage switcher={switcher} title="Group assessments" reload={load}
    description={data?.available && <>{groups.length} enabled groups · Latest 100 assessments in 7 days · IST</>}
    status={data?.available && <div className={styles.scope}><LockKeyhole size={14}/> Read only
      <Pill tone={active ? 'ok' : 'warn'}>{active ? 'Self only' : data.mode === 'self' ? 'Self unverified' : data.mode}</Pill></div>}>
    {error ? <Empty>Could not load assessments. Try refreshing.</Empty> : !data ? <Empty>Loading assessments…</Empty> :
    !data.available ? <Empty>DnyanBrain group list unavailable. Checks are held.</Empty> : <>
      {!data.verified && <p className="pilot-notice" role="alert">Self destination unverified. Sending is disabled.</p>}
      <Metrics items={([
        ['All', 'info'], ['Sent to Self', 'ok'], ['Needs review', 'warn'], ['Unconfirmed', 'violet'],
      ] as const).map(([key,tone]) => ({
        name:key === 'All' ? 'Assessments' : key, tone, selected:filter === key,
        value:results.filter(r => matches(r,key)).length, onClick:() => apply(filter === key ? 'All' : key),
      }))}/>
      <div className={styles.workspace} data-open={!!ref && selected?.ref === ref}>
        <div className={styles.inbox}>
          <div className={styles.controls}>
            <div className={styles.search}>
              <Search size={16}/><input aria-label="Search assessments" placeholder="Search messages or ID" value={query}
                onChange={e => { setQuery(e.target.value); setRef(''); }}/>
              {query && <button aria-label="Clear search" onClick={() => setQuery('')}><X size={15}/></button>}
            </div>
            <select aria-label="Group" value={groupValue} onChange={e => { setGroup(e.target.value); setRef(''); }}>
              <option value="">All groups</option>
              {[...new Set(groups)].map(g => <option key={g} value={g}>{g}</option>)}
            </select>
            <div className={styles.filters} role="group" aria-label="Filter assessments">
              {['All','Checking','Mention','Needs review'].map(f =>
                <button key={f} aria-pressed={filter===f} onClick={() => apply(f)}>{f}</button>)}
            </div>
          </div>
          <div className={styles.results}><b>{visible.length} {visible.length === 1 ? 'result' : 'results'}</b>
            {filter !== 'All' || groupValue || query ? <button onClick={clear}>Clear filters</button> : 'Newest first'}</div>
          <div className={styles.list}>
            {visible.map(r => <button key={r.ref} aria-pressed={selected.ref === r.ref}
              onClick={e => { lastResult.current = e.currentTarget; setRef(r.ref); }}>
              <span className={styles.listTop}><b>{r.group}</b><time>{clock(r.created)}</time></span>
              <span className={styles.preview}>{r.author && <strong>{r.author} · </strong>}{r.text || labels[r.status] || r.status}</span>
              <span className={styles.listBottom}>
                {r.triggers?.length ? <span className={styles.trigger}>
                  {r.triggers[0].kind === 'Mention' ? <AtSign size={14}/> : <MessageCircle size={14}/>}{triggerName(r)}
                </span> : null}
                {attention(r) && r.status === 'sent' ? <Pill tone="warn">Needs review</Pill> : <Delivery run={r}/>}
                <ChevronRight size={15}/>
              </span>
            </button>)}
            {!selected && <Empty>{runs.length ? 'No matches. Try a different group or filter.' : 'No assessments yet.'}</Empty>}
          </div>
        </div>
        {selected ? <Conversation key={selected.ref} run={selected} back={showResults} backRef={backButton}/> :
          <div className={styles.detail}><Empty icon={<Inbox size={26}/>}>{runs.length ? 'No assessments match these filters.' :
            'Receive a personal tag or reply “checking” to a message in an enabled group.'}</Empty></div>}
      </div>
    </>}
  </AutopilotPage>;
}
