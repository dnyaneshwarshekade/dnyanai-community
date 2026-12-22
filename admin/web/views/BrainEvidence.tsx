'use client';

import { useState } from 'react';
import { api } from '@/lib/api';
import { Btn } from '@/components/ui';

type Evidence = { source: string; kind: string; project: string; ts: string; text: string };

export function EvidenceLink({ citation, label }: { citation: string; label: string }) {
  const [row, setRow] = useState<Evidence | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function open() {
    setError('');
    if (row) { setRow(null); return; }
    setBusy(true);
    try { setRow(await api<Evidence>('/api/brain/citation?id=' + encodeURIComponent(citation))); }
    catch { setError('Evidence unavailable. Search again to check the current source.'); }
    finally { setBusy(false); }
  }
  return <div className="small">
    <Btn className="small ghost" disabled={busy} onClick={open}>{busy ? 'Checking…' : row ? 'Hide evidence' : 'Show evidence'} · {label}</Btn>
    {error && <p role="alert">{error}</p>}
    {row && <div><span className="muted">{row.project} · {row.source || row.kind} · {new Date(Number(row.ts)).toLocaleString()}</span>
      <pre className="br-pre">{row.text}</pre></div>}
  </div>;
}

export function Diagnostics({ health }: { health: any }) {
  const data = health?.retrieval;
  if (!data?.mode) return <p className="small muted">Waiting for the first retrieval.</p>;
  return <details open>
    <summary>Latest retrieval · {data.latencyMs} ms</summary>
    <p className="small">{data.candidates} candidates → {data.packed} sources in the brief · {data.budgetBytes} bytes</p>
    <p className="small muted">Passage search {data.mode} · {data.shadow} passage matches {data.window ? '· ' + data.window + ' token limit' : ''}</p>
    <p className="small">{health.emptyRetrievals} empty results in {health.retrievals} retrievals</p>
    {!data.packed && <p className="small">{data.candidates ? 'Check relevance, source status and available space.' : 'Check source ingestion and project access.'}</p>}
  </details>;
}

async function review(action: string, id = '', options = {}) {
  return api('/api/brain/review', { method: 'POST', body: { action, id, ...options } });
}

export function Timeline({ id }: { id: string }) {
  const [when, setWhen] = useState('');
  const [name, setName] = useState('');
  const [history, setHistory] = useState<any>();
  const [status, setStatus] = useState('');
  async function run(action: string) {
    try {
      const result = await review(action, id, { name, at: when ? new Date(when).getTime() : undefined });
      if (action === 'timeline') setHistory(result);
      setStatus(action === 'timeline' ? (result.selected ? 'Matching revision highlighted' : 'No revision for this date') : 'Alias updated');
    } catch { setHistory(undefined); setStatus('Unable to update. Check the source and project.'); }
  }
  return <details className="small"><summary>Revision history and aliases</summary>
    <label>As of <input type="datetime-local" value={when} onChange={e => setWhen(e.target.value)} /></label>
    <Btn className="small" onClick={() => run('timeline')}>Load history</Btn>
    {history?.items.map((r: any) => <details key={r.revision} open={history.selected === r.revision}>
      <summary>{new Date(Number(r.since || r.ts)).toLocaleString()} {history.selected === r.revision && '· selected'}</summary>
      <pre className="br-pre">{r.text}</pre></details>)}
    <label>Exact alias for this project and chat <input value={name} maxLength={100} onChange={e => setName(e.target.value)} /></label>
    <div className="br-actions"><Btn className="small" disabled={!name.trim()} onClick={() => run('alias')}>Add alias</Btn>
      <Btn className="small ghost" disabled={!name.trim()} onClick={() => run('unalias')}>Remove alias</Btn></div>
    <p aria-live="polite">{status}</p></details>;
}

export function ConflictReview() {
  const [items, setItems] = useState<any[]>([]);
  const [status, setStatus] = useState('');
  const [retired, setRetired] = useState('');
  async function load() {
    try {
      const result = await review('conflicts');
      setItems(result.items); setStatus(result.items.length ? 'Compare older and newer sources' : 'No pending conflicts');
    } catch { setStatus('Could not load pending decisions.'); }
  }
  async function decide(action: string, ref: string) {
    try {
      if (action === 'restore') {
        await api('/api/brain/restore', { method: 'POST', body: { id: ref } }); setRetired('');
      } else {
        const result = await review(action, ref);
        if (result.retired) setRetired(result.retired);
      }
      await load();
    } catch { setStatus('Decision unavailable. Reload to check current revisions.'); }
  }
  return <div className="small"><Btn className="small" onClick={load}>Review conflicts</Btn>
    {retired && <Btn className="small ghost" onClick={() => decide('restore', retired)}>Restore previous source</Btn>}
    <p aria-live="polite">{status}</p>
    {items.map(item => <details key={item.ref}><summary>{item.reason} · {item.rows[0].project}</summary>
      {item.rows.map((r: any) => <div key={r.id}><strong>{r.title}</strong> · {r.source || r.kind} · {new Date(Number(r.ts)).toLocaleString()}
        <pre className="br-pre">{r.text}</pre></div>)}
      <div className="br-actions">{['keep','replace','dismiss'].map(action => <Btn className="small" key={action}
        onClick={() => decide(action, item.ref)}>{action === 'keep' ? 'Keep both' : action === 'replace' ? 'Retire older' : 'Dismiss'}</Btn>)}</div>
    </details>)}</div>;
}

export function ReportEvidence({ question }: { question: string }) {
  const [reason, setReason] = useState('wrong source');
  const [consent, setConsent] = useState(false);
  const [status, setStatus] = useState('');
  async function send() {
    try {
      await review('report', '', { question, consent, reason });
      setStatus('Saved for review. Withdraw under Sources.'); setConsent(false);
    } catch { setStatus('Report unavailable. Remove sensitive details and try again.'); }
  }
  return <details className="small"><summary>Report a retrieval problem</summary>
    <select aria-label="Problem" value={reason} onChange={e => setReason(e.target.value)}>
      {['wrong source', 'outdated', 'unsupported', 'missing context'].map(r => <option key={r}>{r}</option>)}
    </select>
    <label><input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} /> Save my redacted question for private testing for up to 30 days</label>
    <Btn className="small" disabled={!consent} onClick={send}>Submit for review</Btn>
    <p aria-live="polite">{status}</p></details>;
}

export function QualityQueue() {
  const [items, setItems] = useState<any[]>([]);
  const [status, setStatus] = useState('');
  const [project, setProject] = useState('');
  const [expected, setExpected] = useState('');
  async function run(action: string, id = '') {
    try {
      const result = await review(action, id, { expected, project });
      const rows = action === 'reports' ? result : await review('reports');
      setItems(rows.items);
      setStatus(action === 'replay' ? (result.pass ? 'Replay passed' : 'Replay failed') : rows.items.length + ' reports');
    } catch { setStatus('Could not complete the review. Check the project and source ID.'); }
  }
  return <div className="small">
    <Btn className="small" onClick={() => run('reports')}>Review feedback</Btn>
    <p aria-live="polite">{status}</p>
    {items.length > 0 && <><label>Project <input value={project} onChange={e => setProject(e.target.value)} /></label>
      <label>Expected memory ID (blank for no result) <input value={expected} onChange={e => setExpected(e.target.value)} /></label></>}
    {items.map(r => <details key={r.id}><summary>{r.reason} · {r.approved ? 'Reviewed' : 'Pending'}</summary>
      <p>{r.question}</p>
      {r.approved ? <><p>{r.project} · {r.expected || 'No result'}</p><Btn className="small" onClick={() => run('replay', r.id)}>Replay</Btn></>
        : <Btn className="small" disabled={!project.trim()} onClick={() => run('approve', r.id)}>Approve test</Btn>}
      <Btn className="small ghost" onClick={() => run('withdraw', r.id)}>Withdraw</Btn>
    </details>)}
  </div>;
}
