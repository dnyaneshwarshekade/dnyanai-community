'use client';
import { useEffect, useMemo, useState } from 'react';
import { ago, chatName, cx, fmtTime } from '@/lib/format';
import { useAdmin } from '@/components/admin';
import { Body, Empty, Panel, Pill, useUi } from '@/components/ui';

const tone = (x: string) => x === 'completed' ? 'ok' : /error|fail/.test(x) ? 'bad' : /interrupt|stop|timeout/.test(x) ? 'warn' : '';

export default function HistoryView() {
  const { state, loadState } = useAdmin();
  const { modal, toast } = useUi();
  const [q, setQ] = useState('');
  const [st, setSt] = useState('');
  const [ch, setCh] = useState('');
  useEffect(() => { loadState().catch(() => {}); }, [loadState]);

  const b = state?.bridge;
  const rows = useMemo(() => (b?.history ? [...b.history].reverse() : []), [b]);
  if (!b) return <Empty>Loading…</Empty>;
  if (b.error) return <Panel><Empty>Bridge unreachable: {b.error}</Empty></Panel>;

  const statuses = [...new Set(rows.map((r: any) => r.status || '?'))] as string[];
  const chats = [...new Set(rows.map((r: any) => r.chat))] as string[];
  const needle = q.toLowerCase();
  const inChat = rows.filter((r: any) => !ch || r.chat === ch);
  const list = inChat.filter((r: any) => (!st || (r.status || '?') === st) && (!needle || JSON.stringify(r).toLowerCase().includes(needle)));
  const count = (s: string) => inChat.filter((r: any) => (r.status || '?') === s).length;
  const commits = inChat.reduce((a: number, r: any) => a + (r.commits || []).length, 0);

  return (
    <div className="pg hi-fit">
      <div className="grid stats pg-stats" role="group" aria-label="Filter by status">
        <button type="button" className={cx('stat', !st && 'on')} aria-pressed={!st} onClick={() => setSt('')}>
          <div className="label">All tasks</div><div className="value">{inChat.length}</div><div className="sub">{commits} commits · {ch ? chatName(ch, b) : `${chats.length} chats`}</div>
        </button>
        {statuses.map(x => (
          <button type="button" key={x} className={cx('stat', tone(x), st === x && 'on')} aria-pressed={st === x} onClick={() => setSt(st === x ? '' : x)}>
            <div className="label">{x}</div><div className="value">{count(x)}</div>
            <div className="sub">{inChat.length ? Math.round((100 * count(x)) / inChat.length) : 0}% · click to filter</div>
          </button>
        ))}
      </div>
      <Panel className="grow" title="Tasks" right={<span className="muted small">{list.length} of {rows.length}</span>}>
        <Body className="bar">
          <div className="toolbar">
            <input type="search" placeholder="Search task, person, commit…" value={q} onChange={e => setQ(e.target.value)} />
            <select value={ch} onChange={e => setCh(e.target.value)} aria-label="Chat"><option value="">All chats</option>{chats.map(x => <option key={x} value={x}>{chatName(x, b)}</option>)}</select>
            {(q || st || ch) && <button className="btn ghost small" onClick={() => { setQ(''); setSt(''); setCh(''); }}>Clear filters</button>}
          </div>
        </Body>
        <Body flush className="table-wrap">
          <table className="rt">
            <thead><tr>{['When', 'Who', 'Project', 'Task', 'Status', 'Commits', ''].map(x => <th key={x}>{x}</th>)}</tr></thead>
            <tbody>
              {list.length ? list.map((r: any, i: number) => (
                <tr key={i}>
                  <td data-label="When" className="small rt-inline nowrap">{fmtTime(r.at)}<div className="muted">{ago(r.at)}</div></td>
                  <td data-label="Who" className="rt-inline">{r.who || r.sender || '?'}<div className="muted small">{chatName(r.chat, b)}</div></td>
                  <td data-label="Project" className="rt-inline">{r.project || '–'}</td>
                  <td data-label="Task" className="task"><div className="clamp" title={r.task}>{r.task}</div>{r.undone && <Pill tone="warn">undone</Pill>}</td>
                  <td className="rt-inline"><Pill tone={tone(r.status || '')}>{r.status || '?'}</Pill></td>
                  <td className="small rt-inline">{(r.commits || []).length
                    ? <a onClick={() => modal('Commits', <div>{r.commits.map((c: any, j: number) => <div key={j} className="mb-2"><code>{c.sha}</code> {c.subject}<div className="muted small">{c.repo}</div></div>)}</div>)}>{r.commits.length} commit(s)</a>
                    : <span className="muted">–</span>}</td>
                  <td className="rt-inline">{r.threadId && <button className="btn ghost small" title={r.threadId} onClick={() => { navigator.clipboard?.writeText(r.threadId); toast('Thread id copied'); }}>Copy id</button>}</td>
                </tr>
              )) : <tr><td colSpan={7}><Empty>No matching tasks.</Empty></td></tr>}
            </tbody>
          </table>
        </Body>
      </Panel>
    </div>
  );
}
