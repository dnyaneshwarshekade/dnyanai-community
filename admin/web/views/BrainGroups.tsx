'use client';
import { useEffect, useState, type ReactNode } from 'react';
import { api } from '@/lib/api';
import { Body, Btn, Panel, Pill } from '@/components/ui';
import './brain-groups.css';

type Counts = Record<string, number>;
type History = {
  archiveMessages?: number; archiveGroups?: number; unified?: boolean; semanticReady?: boolean;
  groups: number; scanned: number; lastScan: number | null; contextReady: boolean; contextEnabled: boolean;
  counts: Counts; discussionCounts: Counts; kinds: Counts; nextPage: number | null;
  notes: { saved: number; group: string; text: string; kind: string; inferred?: boolean }[];
};
const total = (counts: Counts) => Object.values(counts).reduce((a, b) => a + b, 0);
const categories = { recent: 'Statements & outcomes', replies: 'All outcomes', fixes: 'Fixes', decisions: 'Decisions',
  answers: 'Answers', corrections: 'Corrections', discussions: 'Discussions' };
const read = (body: object, signal: AbortSignal) => api<History>('/api/brain/group-history', { method: 'POST', body, signal });
const names: Record<string, string> = { devops: 'DevOps', qa: 'QA', ui: 'UI' };
const label = (key: string) => names[key] || key[0].toUpperCase() + key.slice(1);
const first = { category: 'recent', query: '', page: 1 };

export function BrainGroups({ switcher }: { switcher: ReactNode }) {
  const [summary, setSummary] = useState<History>();
  const [detail, setDetail] = useState<History>();
  const [team, setTeam] = useState('');
  const [draft, setDraft] = useState('');
  const [filter, setFilter] = useState(first);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [searchError, setSearchError] = useState('');
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    async function load(manual: boolean) {
      setBusy(true);
      try {
        const data = await read({ refresh: manual }, signal);
        if (!signal.aborted) { setSummary(data); setError(''); }
      } catch {
        if (!signal.aborted) { setSummary(undefined); setError('Group history unavailable. Check access or retry after the scan finishes.'); }
      } finally {
        if (!signal.aborted) { setBusy(false); timer = setTimeout(() => load(false), 60000); }
      }
    }
    void load(refresh > 0);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [refresh]);

  useEffect(() => {
    setDetail(undefined); setSearchError('');
    if (!team || !summary) return;
    const controller = new AbortController();
    const { signal } = controller;
    read({ team, ...filter }, signal).then(data => {
      if (!signal.aborted) setDetail(data);
    }).catch(() => {
      if (!signal.aborted) setSearchError('Could not read these sources. Try a different search or refresh.');
    });
    return () => controller.abort();
  }, [team, filter, summary]);

  const teams = summary ? Array.from(new Set([...Object.keys(summary.counts), ...Object.keys(summary.discussionCounts)])).sort() : [];
  const choose = (key: string) => {
    setTeam(key); setDraft(''); setFilter({ ...first, category: summary?.counts[key] ? 'recent' : 'discussions' });
  };
  const outcomes = summary ? total(summary.kinds) - (summary.kinds.statement || 0) : 0;
  return <>
    <Panel className="br-scene-panel" title={switcher} right={
      <Btn className="small primary" disabled={busy} onClick={() => setRefresh(n => n + 1)}>{busy ? 'Reading…' : 'Read now'}</Btn>
    }>
      <Body className="bgroups">
        <h2>WhatsApp learning</h2>
        {error && <p role="alert">{error}</p>}
        {!summary && !error && <p role="status">Checking synced groups…</p>}
        {summary && <>
          <p role="status">Checks every minute · Last scan {summary.lastScan ? new Date(summary.lastScan * 1000).toLocaleString() : 'pending'}</p>
          <div className="bgroups-metrics">
            {Object.entries({ Messages: summary.scanned, Groups: summary.groups, Teams: teams.length,
              Statements: summary.kinds.statement || 0, Outcomes: outcomes, Discussions: total(summary.discussionCounts) })
              .map(([name, n]) => <div key={name}><strong>{n.toLocaleString()}</strong>{name}</div>)}
          </div>
          <h3>Contextual extraction <Pill>{summary.contextReady ? 'Ready' : summary.contextEnabled ? 'Indexing' : 'Off'}</Pill></h3>
          <p>{summary.kinds.resolution || 0} reported fixes · {summary.kinds.answer || 0} answers · {summary.kinds.decision || 0} decisions · {summary.kinds.correction || 0} corrections</p>
          {summary.unified && <>
            <h3>Unified self-chat search <Pill>{summary.semanticReady ? 'Ready' : 'Preparing'}</Pill></h3>
            {!!summary.archiveMessages && <p>{summary.archiveMessages.toLocaleString()} searchable messages across {summary.archiveGroups} groups. Private excerpts are unverified and checked again before each reply.</p>}
            <p>Ask a factual question in your own WhatsApp chat to search accessible memories, team notes and group evidence together. Match confidence describes relevance. Verify reported outcomes before acting.</p>
          </>}
          <p>Discussions stay separate from confirmed facts. Inferred links use nearby messages on the same topic.</p>
          <h3>Browse by team</h3>
          {!teams.length && <p>No matching group evidence yet.</p>}
          {teams.map(key => <button type="button" key={key} aria-pressed={team === key} onClick={() => choose(key)}>
            <strong>{label(key)}</strong><span>{summary.counts[key] || 0} statements &amp; outcomes · {summary.discussionCounts[key] || 0} discussions</span>
          </button>)}
        </>}
      </Body>
    </Panel>
    <Panel className="br-side" title={<h2 className="br-title">{team ? label(team) : 'Group evidence'}</h2>}>
      <Body className="bgroups">
        {!team ? <p>Select a team to search its sources in English, Hindi, Marathi or Hinglish.</p> : summary && <>
          <form onSubmit={e => { e.preventDefault(); setFilter({ ...filter, page: 1, query: draft.trim() }); }}>
            <select aria-label="Evidence type" value={filter.category} onChange={e => setFilter({ category: e.target.value, page: 1, query: draft.trim() })}>
              {Object.entries(categories).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
            </select>
            <input type="search" aria-label="Search group history" value={draft} maxLength={300} placeholder="Keyword or ticket" onChange={e => setDraft(e.target.value)} />
            <Btn className="small primary" type="submit">Search</Btn>
          </form>
          <p>Unverified group messages · Check dates and sources before acting.</p>
          {searchError ? <p role="alert">{searchError}</p> : !detail ? <p role="status">Reading sources…</p> : <>
            {!detail.notes.length && <p>No matching sources.</p>}
            {detail.notes.map((note, i) => <article key={i}>
              <small>{note.inferred ? 'Inferred discussion' : label(note.kind)} · Group {note.group} · {new Date(note.saved * 1000).toLocaleDateString()}</small>
              {note.text.split(' → ').map((text, n) => <p key={n} dir="auto">{text}</p>)}
            </article>)}
            {(filter.page > 1 || detail.nextPage) && <nav aria-label="Group evidence pages">
              <Btn className="small" disabled={filter.page === 1} onClick={() => setFilter({ ...filter, page: filter.page - 1 })}>Previous</Btn>
              Page {filter.page}
              <Btn className="small" disabled={!detail.nextPage} onClick={() => setFilter({ ...filter, page: filter.page + 1 })}>Next</Btn>
            </nav>}
          </>}
        </>}
      </Body>
    </Panel>
  </>;
}
