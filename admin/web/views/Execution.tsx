'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

type Model = {
  provider: string;
  model: string;
  count: number;
  success: number;
  score: number | null;
  median: number;
  tokens: number | null;
  measured: number;
};
type Run = {
  id: string;
  project: string;
  at: number;
  status: string;
  node: string;
  seconds: number;
  provider?: string;
  model?: string;
  why: string;
  tokens: number | null;
  steps?: { node: string; status: string; at: number }[];
};
type Snapshot = { models: Model[]; runs: Run[]; recommendations: string[] };
const time = (ms: number) =>
  new Date(ms).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  });
export default function Execution({
  hours,
  checkedAt,
  quotas,
}: {
  hours: number;
  checkedAt: number;
  quotas: Record<string, any>;
}) {
  const [data, setData] = useState<Snapshot>();
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('');
  const name = (id: string) => quotas[id]?.displayName || id;
  useEffect(() => {
    let active = true;
    api<Snapshot>('/api/providers/execution?hours=' + hours)
      .then((d) => {
        if (active) {
          setData(d);
          setError('');
        }
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [hours, checkedAt]);
  if (error)
    return (
      <p role="alert" className="badc">
        {error}
      </p>
    );
  if (!data) return <p>Loading run history…</p>;
  const runs = data.runs.filter((r) =>
    [r.id, r.project, r.status, r.model, r.provider && name(r.provider)]
      .join(' ')
      .toLowerCase()
      .includes(filter.toLowerCase()),
  );
  return (
    <section className="qm">
      <div className="qm-tools">
        <h2>Model performance</h2>
        <small>WhatsApp workflows · {hours === 24 ? 'Past day' : 'Past week'}</small>
      </div>
      {data.recommendations.map((note) => (
        <p key={note} className="qm-note">
          {note}
        </p>
      ))}
      <div className="qm-table">
        <table>
          <thead>
            <tr>
              <th>Account</th>
              <th>Model</th>
              <th>Completed</th>
              <th>Median duration</th>
              <th>Tokens per success</th>
              <th>Score / 100</th>
            </tr>
          </thead>
          <tbody>
            {data.models.map((m) => (
              <tr key={m.provider + '/' + m.model}>
                <td>{name(m.provider)}</td>
                <td>{m.model}</td>
                <td>
                  {m.success} / {m.count}
                </td>
                <td>{m.median}s</td>
                <td>
                  {m.tokens?.toLocaleString() ?? '—'}
                  <small>{m.measured} measured</small>
                </td>
                <td>
                  {m.score ?? 'Collecting data'}
                  {m.score != null && <progress value={m.score} max={100} />}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!data.models.length && <p>No attributed model runs yet.</p>}
      </div>
      <small>
        Scores require 3 runs. Completion contributes up to 80 points and speed up to 20. Durations include
        approval waits. Only measured tokens count.
      </small>
      <div className="qm-tools qm-runs">
        <h2>Recent runs</h2>
        <input
          placeholder="Project, model or status"
          aria-label="Search recent runs"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      </div>
      {runs.map((r) => (
        <details className="qm-run" key={r.id}>
          <summary>
            <b>{r.project || 'Bridge'}</b> · {r.model || r.node} ·{' '}
            <span className={['failed', 'timeout'].includes(r.status) ? 'badc' : ''}>{r.status}</span> ·{' '}
            {time(r.at)} IST
          </summary>
          <p>
            {r.id} · {r.provider ? name(r.provider) : 'Account unrecorded'} · {r.seconds}s to last checkpoint ·{' '}
            {r.tokens === null ? 'Tokens unmeasured' : r.tokens.toLocaleString() + ' tokens'}
          </p>
          {r.why && <p>{r.why}</p>}
          <ol>
            {r.steps?.map((s, i) => (
              <li key={i}>
                {time(s.at)} · {s.node.replaceAll('_', ' ')} · {s.status}
              </li>
            ))}
          </ol>
          {r.status === 'timeout' && (
            <p className="warnc">Check Live for work still running before submitting again.</p>
          )}
          {r.status === 'interrupted' && <p>Review the approval request in the original chat.</p>}
        </details>
      ))}
      {!runs.length && <p>No matching runs.</p>}
    </section>
  );
}
