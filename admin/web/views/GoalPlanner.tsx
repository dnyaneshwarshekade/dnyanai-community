'use client';

import { useState } from 'react';
import { ArrowRight, GitBranch, Lightbulb } from 'lucide-react';
import { api } from '@/lib/api';

export type Advisor = { target: string; projects: string[] };
export type Plan = {
  title: string; query: string; strategy?: string; reason?: string;
  steps: { key: string; scope: string; name: string; description: string; evidence?: string; dependsOn?: string[] }[];
};
type Preview = {
  status: 'ready' | 'blocked' | 'clarify'; question?: string; unsupported?: boolean; uncertainty?: string;
  recommended?: string; rationale?: string; topics?: string[]; options: { objective: string; plan: Plan }[];
};
type Draft = {
  objective: string; unknowns: string[]; recommendation: number; rationale: string;
  approaches: { title: string; tradeoff: string; steps: { kind: string; task: string; evidence: string; after: number[] }[] }[];
};

function Advisory({ draft }: { draft: Draft }) {
  return <div className="eng-draft">
    <h3><Lightbulb size={16}/> AI draft · for human review only</h3>
    <p>{draft.objective}</p>
    <p><strong>Open questions</strong></p>
    <ul>{draft.unknowns.map((text,i) => <li key={i}>{text}</li>)}</ul>
    <div className="eng-options">
      {draft.approaches.map((item,i) => <section className="eng-option" key={i}>
        <h4>{i+1}. {item.title} {draft.recommendation === i+1 && <small>Suggested</small>}</h4>
        <p>{item.tradeoff}</p>
        <ol>{item.steps.map((step,j) => <li key={j}>
          <small>{step.kind}{step.after.length ? ' · after ' + step.after.join(', ') : ''}</small>
          <div>{step.task}</div><p className="small muted">Evidence · {step.evidence}</p>
        </li>)}</ol>
      </section>)}
    </div>
    <p><strong>Why option {draft.recommendation}?</strong> {draft.rationale}</p>
    <p className="small muted">Unverified advice. This draft cannot start an inspection and is cleared when you leave this view.</p>
  </div>;
}

type Props = {
  project: string; advisor?: Advisor; paused: boolean; locked: boolean;
  onChoose: (goal: string, objective: string) => Promise<void>;
};

export default function GoalPlanner({ project, advisor, paused, locked, onChoose }: Props) {
  const [goal, setGoal] = useState('');
  const [preview, setPreview] = useState<Preview>();
  const [draft, setDraft] = useState<Draft>();
  const [pending, setPending] = useState<'preview' | 'advice'>();
  const [error, setError] = useState('');
  const busy = locked || !!pending;
  const canAdvise = advisor?.projects.includes(project) && (preview?.status === 'ready' || preview?.unsupported);

  async function request(mode: 'preview' | 'advice') {
    setError('');
    setPending(mode);
    setDraft(undefined);
    const body = { project, goal: goal.trim() };
    try {
      if (mode === 'preview') {
        setPreview(undefined);
        setPreview(await api<Preview>('/api/engines/reason', { method: 'POST', body }));
      } else if (canAdvise && !paused) {
        setDraft(await api<Draft>('/api/engines/advice', {
          method: 'POST', body: { ...body, target: advisor.target, consent: true },
        }));
      }
    } catch (e) { setError((e as Error).message); }
    finally { setPending(undefined); }
  }

  return <div className="eng-planner">
    <label htmlFor="eng-goal">What should Dnyan AI check?</label>
    <textarea id="eng-goal" rows={3} maxLength={600} value={goal} disabled={busy}
      placeholder="Check release readiness, QA and recent incidents"
      onChange={e => { setGoal(e.target.value); setPreview(undefined); setDraft(undefined); setError(''); }}/>
    <div className="eng-line">
      <button className="btn primary" disabled={busy || !project || goal.trim().length < 2} onClick={() => request('preview')}>
        <GitBranch size={15}/> {pending === 'preview' ? 'Planning…' : 'Analyze goal'}
      </button>
      <span className="small muted">English · मराठी · Hinglish · Local analysis · Keep secrets out</span>
    </div>
    {error && <p role="alert">{error}</p>}
    {preview && <div aria-live="polite">
      {preview.question && <p className="eng-warning"><strong>{preview.status === 'blocked' ? 'Change blocked' : 'Clarification needed'} · </strong>{preview.question}</p>}
      {preview.status === 'ready' && <>
        <p><strong>Matched topics</strong> · {preview.topics.join(' · ')}</p>
        <p className="small muted">{preview.uncertainty}</p>
        <div className="eng-options">{preview.options.map(({objective, plan}) =>
          <section className="eng-option" key={objective}>
            <h4>{plan.strategy} {preview.recommended === objective && <small>Suggested</small>}</h4>
            {preview.recommended === objective && <p className="eng-suggestion">{preview.rationale}</p>}
            <p>{plan.reason}</p>
            {plan.query && <p className="small muted">Project search · {plan.query}</p>}
            <ol>{plan.steps.map(s => <li key={s.key}>
              <strong>{s.name}</strong> <small>{s.scope}{s.dependsOn.length ? ' · after verified project evidence' : ''}</small>
              <div className="small muted">{s.evidence}</div>
            </li>)}</ol>
            <button className="btn" disabled={busy} onClick={() => onChoose(goal.trim(), objective)}>
              Create plan <ArrowRight size={14}/>
            </button>
          </section>)}</div>
      </>}
      {canAdvise && <div className="eng-consent">
        <p className="small">Optional · Send only your goal to <strong>{advisor.target}</strong> for two advisory plans.
          The provider may retain the text or charge for usage. No project evidence is sent.</p>
        <button className="btn small" disabled={busy || paused} onClick={() => request('advice')}>
          {pending === 'advice' ? 'Drafting…' : 'Send goal for AI draft'}
        </button>
      </div>}
      {draft && canAdvise && <Advisory draft={draft}/>}
    </div>}
  </div>;
}
