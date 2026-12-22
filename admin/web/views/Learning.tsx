'use client';

import { History } from 'lucide-react';
import ForecastControls, {type Forecast, type ForecastAction} from './Forecast';
import type { Run } from './Engines';

type Outcome = { kind: 'verified' | 'gap'; keys: string[] };
type Sample = { id: string; at: number; keys: string[] };
type Case = Sample & Outcome & { actor: string; expires: number };
type Metrics = { runs: number; hits: number; falseAlarms: number; misses: number; errors: number; baselineErrors: number };
type Proposal = { samples: number; counts: Record<string,number>; warnings: string[] };
type Trial = Proposal & {
  id: string; status: 'testing' | 'ready' | 'rejected' | 'active'; training: string[];
  tests: Sample[]; metrics: Metrics; recent: Sample[]; live: Metrics;
  actor: string; started: number; expires: number; promotedBy?: string; promoted?: number;
};
type Group = {
  forecast?: Forecast;
  id: string; project: string; objective: string; title: string; available: boolean; cases: Case[];
  trial?: Trial; proposal: Proposal; needsFreshCase?: boolean;
  lastChange?: {reason: string; at: number; metrics: Metrics; live: Metrics};
};
export type Learning = {
  groups: Group[]; names: Record<string,string>; minimum: number; testSize: number;
  previews: Record<string,{ group?: string; outcome?: Outcome; watch?: string[]; evaluating?: boolean; gaps?: Record<string,number> }>;
};
export type LearningAction = ForecastAction | 'learn' | 'forgetCase' | 'evaluate' | 'promote' | 'discardTrial' | 'rollback';
type Props = {
  data: Learning; paused: boolean; locked: boolean;
  send: (action: LearningAction | 'repeat', id: string) => void;
};

const short = (id: string) => id.slice(0,7);
const date = (at: number) => new Date(at).toLocaleString();
const names = (data: Learning, keys: string[]) => keys.map(key=>data.names[key]).join(', ') || 'No findings';
const guidance: Record<string,string> = {
  qa: 'Check QA settings, repository access and the deployment branch.',
  memory: 'Confirm project sources are available and current.',
  backup: 'Check the last successful backup and its history.',
  monitor: 'Check for stale scans and unresolved alerts.',
};

export function LearningNotice({run, data, paused, locked, send}: Props & {run: Run}) {
  const view = data.previews[run.id];
  const result = view?.outcome;
  const gaps = Object.entries(view?.gaps || {});
  if (run.learningUse) return <p className="small muted">Learning history · {run.learningUse}</p>;
  if (!result && !view?.watch && !view?.evaluating && !gaps.length) return null;
  return <section className="eng-lesson" aria-label="Inspection learning">
    {view.watch && <>
      <strong>Recurring findings to watch</strong>
      {view.watch.map(key=><p key={key}><b>{data.names[key]}</b> · {guidance[key]}</p>)}
      <p className="small muted">Based on an approved rule. This inspection still checks every step.</p>
    </>}
    {view.evaluating && <p>This inspection can count toward the current evaluation if all checks verify.</p>}
    {!!gaps.length && <p className="small">Past verification gaps · {gaps.map(([key,n])=>data.names[key]+' × '+n).join(', ')}. Confirm access before relying on these checks.</p>}
    {result && <>
      <strong>{result.kind==='gap' ? 'Verification gaps' : 'Verified outcome'} · {names(data,result.keys)}</strong>
      <p className="small muted">{result.kind==='gap' ? 'Record which checks could not verify. Gaps stay out of forecasts.' :
        'Confirm this result for future warning estimates. Clear inspections count too.'} The learning record keeps check categories and review metadata for 30 days from completion.</p>
      <button className="btn small" disabled={locked || paused} onClick={()=>send('learn',run.id)}>
        {result.kind==='gap' ? 'Record verification gap' : 'Retain reviewed outcome'}
      </button>
    </>}
  </section>;
}

function Score({value}: {value: Metrics}) {
  return <dl className="eng-score">
    <div><dt>Errors without warnings</dt><dd>{value.baselineErrors}</dd></div>
    <div><dt>Errors with warnings</dt><dd>{value.errors}</dd></div>
    <div><dt>Correct warnings</dt><dd>{value.hits}</dd></div>
    <div><dt>False alarms</dt><dd>{value.falseAlarms}</dd></div>
    <div><dt>Missed findings</dt><dd>{value.misses}</dd></div>
  </dl>;
}

function Cycle({group, data, paused, locked, send, runs}: Props & {group: Group; runs: Run[]}) {
  const {trial, proposal, lastChange} = group;
  const base = trial || proposal;
  const active = trial?.status === 'active';
  const disabled = paused || locked || !group.available;
  const eligible = proposal.samples >= data.minimum && !!proposal.warnings.length && !group.needsFreshCase;
  const previous = runs.find(r=>data.previews[r.id]?.group===group.id && r.ended && r.assessment);
  return <article className="eng-cycle">
    <div className="eng-line"><strong>{group.project} · {group.title}</strong>
      <span className="eng-status" data-state={!group.available ? 'failed' : active ? 'verified' : 'queued'}>
        {!group.available ? 'Scope changed' : trial?.status || (eligible ? 'Candidate' : 'Collecting')}
      </span>
    </div>
    <p className="muted small">{group.objective} · {base.samples} verified cases · {group.cases.filter(c=>c.kind==='gap').length} gaps</p>
    {!group.available && <p className="eng-warning">This scope is unavailable. No warnings apply.</p>}
    {base.samples >= data.minimum && !!base.warnings.length && <p>
      <strong>{active ? 'Warnings' : 'Proposed warnings'}</strong> · {base.warnings.map(key=>data.names[key]+' ('+base.counts[key]+'/'+base.samples+')').join(', ')}
    </p>}
    {!trial && <>
      {lastChange && <details><summary>{lastChange.reason} · {date(lastChange.at)}</summary>
        <p>Last evaluation · {lastChange.metrics.runs} inspections</p><Score value={lastChange.metrics}/>
        {!!lastChange.live.runs && <><p>Last live window · {lastChange.live.runs} inspections</p><Score value={lastChange.live}/></>}
      </details>}
      <p className="small">{group.needsFreshCase ? 'Review a new result before another evaluation.' :
        eligible ? 'Freeze these cases. The next '+data.testSize+' newly planned, fully verified inspections will test the warnings. No work starts automatically.' :
        'Retain at least '+data.minimum+' verified results. A finding must appear in at least two thirds of them.'}</p>
      <button className="btn small" disabled={disabled || !eligible} onClick={()=>send('evaluate',group.id)}>Start evaluation</button>
    </>}
    {trial && <>
      <p className="small">Evaluation {short(trial.id)} · Started by {trial.actor} · Expires {date(trial.expires)}</p>
      <p><strong>Held-out inspections · {trial.metrics.runs}/{data.testSize}</strong></p>
      <progress aria-label="Held-out inspections" value={trial.metrics.runs} max={data.testSize}/>
      <Score value={trial.metrics}/>
      <p className="small muted">Errors count false alarms plus missed findings. Promotion requires fewer errors and at least two correct predictions per warning in three tests.</p>
      {trial.status==='testing' && <p>Only new matching plans count. Each needs separate approval.</p>}
      {trial.status==='rejected' && <p className="eng-warning">This candidate missed the promotion criteria. Discard it and collect fresh evidence.</p>}
      {trial.status==='ready' && <p>Review the test results before enabling advisory warnings for future plans. Three inspections are a small sample.</p>}
      {active && <>
        <p>Promoted by {trial.promotedBy} · {date(trial.promoted!)}</p>
        <p className="small">Live checks · {trial.live.runs}/{data.testSize}. Two false alarms for any warning in the last three verified inspections trigger automatic rollback.</p>
        {!!trial.live.runs && <>
          <Score value={trial.live}/>
          <details><summary>Inspect live results</summary>
            {trial.recent.map(row=><p key={row.id}>{short(row.id)} · {date(row.at)} · {names(data,row.keys)}</p>)}
          </details>
        </>}
      </>}
      {!!trial.tests.length && <details><summary>Inspect evaluation results</summary>
        {trial.tests.map(row=><p key={row.id}>{short(row.id)} · {date(row.at)} · {names(data,row.keys)}</p>)}
      </details>}
      <div className="btn-row">
        {trial.status==='testing' && previous && <button className="btn small" disabled={disabled} onClick={()=>send('repeat',previous.id)}>Plan next test</button>}
        {trial.status==='ready' && <button className="btn primary small" disabled={disabled} onClick={()=>send('promote',group.id)}>Promote warnings</button>}
        <button className="btn danger small" disabled={locked} onClick={()=>send(active?'rollback':'discardTrial',group.id)}>{active?'Roll back warnings':'Discard evaluation'}</button>
      </div>
    </>}
    {group.forecast && <ForecastControls key={group.forecast.since} data={group.forecast} names={data.names} samples={proposal.samples}
      paused={paused} locked={locked} available={group.available} send={action=>send(action,group.id)}/>}
    <details>
      <summary>Retained cases ({group.cases.length})</summary>
      {group.forecast?.enabled && <p>Withdrawing a verified case clears forecasts that used it. Forecasting stops below {group.forecast.minimum} verified cases.</p>}
      {group.cases.map(c=><div key={c.id} className="eng-row">
        <div><strong>{c.kind==='gap'?'Unverified · ':''}{names(data,c.keys)}</strong>
          <br/><small>{short(c.id)} · {c.actor} · {date(c.at)} · Expires {date(c.expires)}</small></div>
        <button className="btn small" disabled={locked} onClick={()=>send('forgetCase',c.id)}>
          {trial?.training.includes(c.id) ? active?'Withdraw and roll back':'Withdraw and stop evaluation' : 'Withdraw case'}
        </button>
      </div>)}
    </details>
  </article>;
}

export default function LearningPanel(props: Props & {runs: Run[]}) {
  const {groups} = props.data;
  return <section className="panel">
    <div className="panel-head"><h2 className="eng-line"><History size={17} aria-hidden/> Dnyan Learning Engine</h2>
      <small>{groups.filter(g=>g.available && g.trial?.status==='active').length} active rules</small>
    </div>
    <div className="panel-body">
      <div className="muted small">Forecast recurring findings for each project and objective. Rules only add reminders. Checks, permissions and approvals stay unchanged.</div>
      {!groups.length && <p>Complete a full inspection and retain its reviewed outcome to start learning. Five reviewed, verified outcomes unlock optional forecasts.</p>}
      {groups.map(group=><Cycle key={group.id} {...props} group={group}/>)}
    </div>
  </section>;
}
