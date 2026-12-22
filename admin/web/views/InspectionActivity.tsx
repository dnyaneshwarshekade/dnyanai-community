'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import type { Run } from './Engines';
import { reviewing } from './TeamReview';

const activityAt = (r: Run) => r.review?.decided || r.review?.ended || r.review?.started || r.ended || r.created;
const live = (r: Run) => reviewing(r) || ['queued', 'running'].includes(r.status);

export default function InspectionActivity() {
  const [runs, setRuns] = useState<Run[]>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const data = await api<{ runs: Run[] }>('/api/engines', {signal: controller.signal});
        if (controller.signal.aborted) return;
        const items = data.runs.filter(run => run.schedule || run.review);
        const active = items.filter(live).sort((a,b) => Number(b.status === 'running') - Number(a.status === 'running'));
        const recent = items.filter(r => !live(r)).sort((a,b) => activityAt(b) - activityAt(a)).slice(0, 5);
        setRuns([...active, ...recent]);
        setError(false);
      } catch {
        if (!controller.signal.aborted) setError(true);
      }
      if (!controller.signal.aborted) timer = setTimeout(refresh, 4000);
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, []);
  return <section className="of-pop of-inspections" aria-label="Inspections and team reviews">
    <h4>Inspections and team reviews</h4>
    <p>Current queue and five latest results · <a href="#engines">Manage in AI Engines</a></p>
    {error ? <p role="alert">Updates unavailable. Retrying…</p> : !runs ? <p>Loading…</p> :
      !runs.length && <p>No background inspections or team reviews yet.</p>}
    {runs?.map(run => <article key={run.id}>
      <strong>{run.project} · {run.id.slice(0, 7)} · {run.status}</strong>
      <p>{run.plan.title}{run.reason && ' · ' + run.reason}</p>
      {run.review && <div>
        <b>Team review · {run.review.status}</b> · {run.review.target || 'Local rules'}
        {Object.entries(run.review.roles).map(([role, vote]) =>
          <div key={role}>{role} → {run.plan.steps.find(step => step.key === vote.order[0])?.name}</div>)}
        {run.review.focus && <div>Owner chose {run.plan.steps.find(s=>s.key===run.review?.focus)?.name} · Plan {run.review.child?.slice(0,7)}</div>}
        {run.review.reason && <div>{run.review.reason}</div>}
      </div>}
      {run.plan.steps.map(step => {
        const progress = run.progress?.[step.key];
        const check = run.checks.find(item => item.key === step.key);
        return <div key={step.key}>
          <b>{step.name}</b> · {progress ? progress.status + ' · ' + progress.attempts + '/' + run.schedule?.maxAttempts + ' attempts' :
            check?.verified ? 'verified' : 'unverified'}
          {check && <div>{check.summary}{check.advice && ' · ' + check.advice}</div>}
          {!check && progress?.lastError && <div>{progress.lastError}</div>}
        </div>;
      })}
    </article>)}
  </section>;
}
