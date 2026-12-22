'use client';

import { Users } from 'lucide-react';
import type { Run } from './Engines';
import type { Advisor } from './GoalPlanner';

const roles = { evidence: 'Evidence reviewer', risk: 'Risk reviewer', coordinator: 'Coordinator' };
const reasons = {
  unverified: 'Evidence is unverified', finding: 'Finding needs review', regression: 'New issue since baseline',
  prerequisite: 'Blocks other checks', server: 'Shared server scope', project: 'Project scope',
};
type Role = keyof typeof roles;
export type ReviewFacts = Record<string, Record<keyof typeof reasons, boolean>>;
type Ranking = { order: string[]; reason: keyof typeof reasons };
export type Review = {
  mode: 'local' | 'ai'; target?: string; actor: string; started: number; expires?: number; ended?: number; decided?: number;
  status: 'queued' | 'analyzing' | 'coordinating' | 'ready' | 'assigned' | 'failed' | 'cancelled';
  roles: Partial<Record<Role, Ranking>>; reason?: string; focus?: string; child?: string; decidedBy?: string;
};
export type TeamAction =
  | {action: 'review'; review: {mode: 'local'} | {mode: 'ai'; target: string; consent: true}}
  | {action: 'stopReview'}
  | {action: 'handoff'; focus: string};

export function reviewing(run: Run) {
  return !!run.review && ['queued','analyzing','coordinating'].includes(run.review.status);
}

type Props = {
  run: Run; advisor?: Advisor; disabled: boolean; teamBusy: boolean;
  send: (command: TeamAction) => void; openChild?: () => void;
};

export default function TeamReview({run, advisor, disabled, teamBusy, send, openChild}: Props) {
  const review = run.review;
  const starting = !review || ['failed', 'cancelled'].includes(review.status);
  const facts = Object.entries(run.reviewFacts || {});
  const issues = facts.some(([,flags])=>flags.unverified || flags.finding);
  const count = facts.length;
  const name = (key: string) => run.plan.steps.find(s => s.key === key)?.name || key;
  const votes = review?.roles;
  const split = votes?.evidence && votes.risk && votes.evidence.order[0] !== votes.risk.order[0];
  const order = votes?.coordinator?.order || [];
  return <section className="eng-review" aria-label="Team review">
    <div className="eng-line"><Users size={17} aria-hidden/><strong>Team review</strong>
      {review && <span className="eng-status" data-state={review.status}>{review.status}</span>}
    </div>
    {review && <p className="small muted">{review.target || 'Local rules'} · Requested by {review.actor} · {new Date(review.started).toLocaleString()}</p>}
    {review?.reason && <p role="status" className="eng-warning">{review.reason}</p>}
    {starting ? <>
      <p>{issues ? 'Prioritize unresolved checks before rechecking healthy ones.' : 'Choose a spot check for a second look.'}
        {' '}Two reviewers rank {count} {count === 1 ? 'check' : 'checks'} by evidence and operational risk. A coordinator recommends where to start.</p>
      <details className="eng-review-facts">
        <summary>Review input · {count} {count === 1 ? 'check' : 'checks'}</summary>
        {facts.map(([key,flags])=><p key={key}><strong>{name(key)}</strong> · {(Object.keys(reasons) as (keyof typeof reasons)[])
          .filter(flag=>flags[flag]).map(flag=>reasons[flag]).join(' · ')}</p>)}
      </details>
      <div className="eng-consent">
        <button className="btn" disabled={disabled} onClick={()=>send({action:'review',review:{mode:'local'}})}>Compare locally</button>
        <p className="muted small">Uses fixed rules. No model calls. Choose one review method per inspection.</p>
      </div>
      {count > 1 && advisor?.projects.includes(run.project) && <div className="eng-consent">
        <button className="btn" disabled={disabled || teamBusy} onClick={()=>send({action:'review',review:{mode:'ai',target:advisor.target,consent:true}})}>Send to AI team</button>
        <p className="muted small">Send check types and status flags to {advisor.target}. Up to three calls to the same model in separate roles, with rankings shared with the coordinator. No project name, goal or source text. {teamBusy && 'Another review is active.'}</p>
      </div>}
    </> : <>
      <div className="eng-review-grid">
        {(Object.keys(roles) as Role[]).map(role=>{
          const vote = votes?.[role];
          return <div key={role}>
            <small>{roles[role]}</small>
            {vote ? <><strong>{name(vote.order[0])}</strong>
              <span>{reasons[vote.reason]}</span>
              {vote.order.length > 1 && <small>Then {vote.order.slice(1).map(name).join(' → ')}</small>}
            </> : <span>{review.status === 'queued' || role === 'coordinator' && review.status === 'analyzing' ? 'Waiting' : 'Reviewing…'}</span>}
          </div>;
        })}
      </div>
      {reviewing(run) && <div className="eng-consent">
        <button className="btn danger" onClick={()=>send({action:'stopReview'})} disabled={disabled}>Stop review</button>
        <p className="small muted" role="status">Waiting for {review.status === 'coordinating' ? 'the coordinator' : 'both reviewers'}. Expires {new Date(review.expires!).toLocaleTimeString()}.</p>
      </div>}
      {review.status === 'ready' && <div>
        <p role="status"><strong>{split ? 'Reviewers disagree.' : 'Reviewers agree.'}</strong> The coordinator suggests {name(order[0])} first.</p>
        <p className="small muted">Choose one specialist. The new plan includes required prerequisites and waits for approval. The original findings stay unchanged.</p>
        <div className="btn-row">{order.map((key, i) =>
          <button key={key} disabled={disabled} className={'btn small' + (!i ? ' primary' : '')} onClick={()=>send({action:'handoff',focus:key})}>Plan recheck · {name(key)}</button>)}</div>
      </div>}
      {review.status === 'assigned' && <p>{review.decidedBy} chose {name(review.focus!)} · {openChild ?
        <button className="btn small" onClick={openChild}>Open plan {review.child?.slice(0,7)}</button> :
        'Plan ' + review.child?.slice(0,7) + ' left the retained history'}</p>}
    </>}
  </section>;
}
