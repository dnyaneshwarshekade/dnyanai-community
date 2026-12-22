'use client';
// Plain lists for the Asana page: my tasks as rows, replies to read, and work handed to other people.
import { useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { ago, cx } from '@/lib/format';
import { byPerson, idleDays, signals, sortTasks, type Handed, type Reply, type SortKey, type Task } from '@/lib/asana';
import { Due, Priority, type Handlers, type Rank } from './wall';

const SORTS: [SortKey, string][] = [['due', 'Due'], ['priority', 'Priority'], ['project', 'Project'], ['idle', 'Longest idle']];
const where = (t: Task) => [t.project || (t.parent && `under ${t.parent}`), t.sprint, t.contextLabel].filter(Boolean).join(' · ');

export function Signals({ t, today }: { t: Task; today: string }) {
  const s = signals(t, today);
  return s.length ? <span className="dw-sig" title={s.join(' · ')}>{s.join(' · ')}</span> : null;
}

const Out = ({ url }: { url: string | null }) => url ? <a className="as-out" href={url} target="_blank" rel="noopener noreferrer">Asana <ExternalLink size={12} aria-hidden /></a> : null;

export function Rows({ tasks, today, ranks, ordered, selected, empty, onAct, onDetails }: {
  tasks: Task[]; today: string; ranks: Map<string, Rank>; ordered: boolean; selected: string; empty: React.ReactNode;
} & Handlers) {
  const [sort, setSort] = useState<SortKey | ''>('');
  const shown = sort ? sortTasks(tasks, sort, today) : tasks;
  return <div className="as-sheet">
    <div className="as-sort" role="group" aria-label="Sort by">
      <span>{tasks.length} {tasks.length === 1 ? 'task' : 'tasks'}</span>
      {ordered && <button className={cx(!sort && 'on')} aria-pressed={!sort} onClick={() => setSort('')}>Suggested</button>}
      {SORTS.map(([k, label]) => {
        const on = sort === k || (!sort && !ordered && k === 'due');
        return <button key={k} className={cx(on && 'on')} aria-pressed={on} onClick={() => setSort(k)}>{label}</button>;
      })}
    </div>
    {!tasks.length && <div className="as-none">{empty}</div>}
    <ul className="as-rows" tabIndex={0} aria-label="Tasks">{shown.map(t => {
      const rank = ranks.get(t.gid);
      return <li key={t.gid} data-gid={t.gid} className={cx(selected === t.gid && 'on', t.completed && 'done')}>
        <div className="as-row-main">
          <button className="dw-name" onClick={() => onDetails(t.gid)}>{rank && <b className="dw-num" title="Order the model suggests">{rank.n}</b>}{t.name}</button>
          <p>{where(t) && <span className="dw-proj">{where(t)}</span>}<Signals t={t} today={today} /></p>
          {rank && <p className="as-why">{rank.why}</p>}
        </div>
        <div className="as-row-due"><Due t={t} today={today} /><Priority t={t} /></div>
        <div className="as-row-act">
          {t.completed
            ? <button onClick={() => onAct('reopen', t)}>Reopen</button>
            : <><button className="brand" onClick={() => onAct('done', t)}>Done</button><button onClick={() => onAct('snooze', t)}>Snooze</button></>}
        </div>
      </li>;
    })}</ul>
  </div>;
}

const ReplyRow = ({ r, onDetails, onReply }: { r: Reply; onDetails: (gid: string) => void; onReply: (r: Reply) => void }) => <li>
  <p className="as-who"><b>{r.by || 'Someone'}</b>{r.mentioned && <em>mentions me</em>}<span title={new Date(r.at).toLocaleString('en-IN')}>{ago(r.at)}</span>{r.count > 1 && <span>{r.count} new</span>}</p>
  <p className="as-quote">{r.text}</p>
  <div className="as-foot">
    {r.mine ? <button className="dw-name" onClick={() => onDetails(r.gid)}>{r.name}</button> : <span className="dw-name">{r.name}</span>}
    <span className="as-of">{r.mine ? 'my task' : r.assignee ? `with ${r.assignee}` : 'no assignee'}</span>
    {r.mine && <button className="as-btn" onClick={() => onReply(r)}>Reply</button>}
    <Out url={r.url} />
  </div>
</li>;

export function Replies({ items, days, missing, onDetails, onReply }: {
  items: Reply[]; days: number; missing: number; onDetails: (gid: string) => void; onReply: (r: Reply) => void;
}) {
  const mentioned = (r: Reply) => Number(r.mentioned || r.mine);
  const people = items.filter(r => !r.bot).sort((a, b) => mentioned(b) - mentioned(a) || b.at.localeCompare(a.at)), bots = items.filter(r => r.bot);
  return <div className="as-sheet" tabIndex={0}>
    <p className="as-lead">Comments from the last {days} days that came after my last word, on my tasks and on tasks I follow.{missing > 0 && <b> {missing} tasks could not be read.</b>}</p>
    {people.length ? <ul className="as-replies">{people.map(r => <ReplyRow key={r.gid} r={r} onDetails={onDetails} onReply={onReply} />)}</ul> : <p className="as-none">Nobody is waiting for a reply.</p>}
    {bots.length > 0 && <details className="as-group"><summary>{bots[0].by} <small>{bots.length} tasks with updates</small></summary>
      <ul className="as-replies">{bots.map(r => <ReplyRow key={r.gid} r={r} onDetails={onDetails} onReply={onReply} />)}</ul></details>}
  </div>;
}

export function HandedOver({ tasks, today, filtered }: { tasks: Handed[]; today: string; filtered: boolean }) {
  const people = byPerson(tasks);
  return <div className="as-sheet" tabIndex={0}>
    <p className="as-lead">Open tasks I assigned to someone else. Late ones come first.</p>
    {!people.length && <p className="as-none">{filtered ? 'Nothing matches.' : 'I have not handed over any open task.'}</p>}
    {people.map(p => <details key={p.name} className="as-group" open={p.kind === 'person' || filtered}>
      <summary>{p.name} <small>{p.tasks.length} open{p.late > 0 && <b className="late">, {p.late} late</b>}</small></summary>
      <ul className="as-rows">{p.tasks.map(t => <li key={t.gid}>
        <div className="as-row-main"><span className="dw-name">{t.name}</span>
          <p>{where(t) && <span className="dw-proj">{where(t)}</span>}{t.section && <span>{t.section}</span>}{idleDays(t, today) >= 3 && <span>no change for {idleDays(t, today)}d</span>}</p></div>
        <div className="as-row-due"><Due t={t} today={today} /><Priority t={t} /></div>
        <div className="as-row-act"><Out url={t.url} /></div>
      </li>)}</ul>
    </details>)}
  </div>;
}
