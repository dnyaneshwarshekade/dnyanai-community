'use client';

import { useCallback, useEffect, useState } from 'react';
import { BrainCircuit, CheckCircle2, CircleAlert, CircleDashed, History, ListChecks, Pause, Play, RefreshCw, ShieldCheck, Workflow } from 'lucide-react';
import { useAdmin } from '@/components/admin';
import { api } from '@/lib/api';
import { EvidenceLink } from './BrainEvidence';
import GoalPlanner, { type Advisor, type Plan } from './GoalPlanner';
import TeamReview, { reviewing, type Review, type ReviewFacts, type TeamAction } from './TeamReview';
import { ForecastNotice } from './Forecast';
import LearningPanel, { LearningNotice, type Learning, type LearningAction } from './Learning';
import './engines.css';

type Check = { key: string; verified: boolean; summary: string; advice: string; citations: string[]; change?: string };
type Scope = { id: string; project: string; objective: string };
type Schedule = {
  priority: 'normal' | 'high'; delayMinutes: number; budgetSeconds: number; stepSeconds: number; maxAttempts: number;
};
export type Run = Scope & {
  learningUse?: string;
  schedule?: Schedule & { actor: string; readyAt: number; expires: number };
  progress?: Record<string, {status: string; attempts: number; retryAt?: number; lastError?: string; ended?: number}>;
  review?: Review; reviewFacts?: ReviewFacts; retry?: {parent: string; review?: string}; assessment?: {decision: string; limit: string; next: {key: string; name: string; action: string}[]};
  plan: Plan; status: 'planned' | 'queued' | 'running' | 'failed' | 'verified' | 'cancelled';
  created: number; ended?: number; reason?: string; checks: Check[]; comparedTo?: string; followup?: string;
};
type Dashboard = {
  learning?: Learning;
  advisor?: Advisor; projects: string[]; objectives: Record<string, Plan>; paused: boolean; budget: number; version: number;
  runs: Run[]; baselines: (Scope & { at: number; title?: string; flagged: string[] })[];
  events: { at: number; actor: string; action: string; id: string }[];
};
type Action = LearningAction | TeamAction | 'queue' | 'compose' | 'replan' | 'plan' | 'approve' | 'repeat' | 'followup' | 'save' | 'withdraw' | 'cancel' | 'pause' | 'resume';
const link: Record<string, string> = { memory: '#brain', qa: '#config', monitor: '#studio/health', backup: '#studio/backup' };
const date = (at: number) => new Date(at).toLocaleString();
const short = (id: string) => id.slice(0, 7);
const issues = (run: Run) => run.checks.filter(c => c.advice).length;

function BackgroundApproval({ disabled, approve }: { disabled: boolean; approve: (schedule: Schedule) => void }) {
  const [options, setOptions] = useState<Schedule>({
    priority: 'normal', delayMinutes: 0, budgetSeconds: 60, stepSeconds: 8, maxAttempts: 2,
  });
  const settings = [
    ['delayMinutes', 'Start after', [0, 5, 15, 30, 60], ' min'],
    ['budgetSeconds', 'Time to finish', [30, 60, 120], 's'],
    ['stepSeconds', 'Per attempt', [3, 8, 15], 's'],
    ['maxAttempts', 'Attempts per step', [1, 2, 3], ''],
  ] as const;
  return <details className="eng-schedule">
    <summary>Run in the background</summary>
    <p>Approve this plan once. It can continue after you close the tab or restart the gateway.
      Only interrupted reads and temporary service failures can retry.</p>
    <div className="eng-form">
      {settings.map(([key, label, values, unit]) => <label key={key}>{label}
        <select value={options[key]} onChange={e => setOptions({...options, [key]: Number(e.target.value)})}>
          {values.map(value => <option key={value} value={value}>{value ? value + unit : 'As soon as available'}</option>)}
        </select>
      </label>)}
      <label>Queue priority
        <select value={options.priority} onChange={e => setOptions({...options, priority: e.target.value as Schedule['priority']})}>
          <option value="normal">Normal</option><option value="high">High</option>
        </select>
      </label>
    </div>
    <p className="small muted">The {options.budgetSeconds}s limit starts after the selected delay and includes time waiting for another inspection. Pausing cancels all queued and active runs.</p>
    <button className="btn primary" disabled={disabled} onClick={() => approve(options)}>Approve and queue</button>
  </details>;
}

function Status({ run }: { run: Run }) {
  const label = run.status === 'verified' && issues(run) ? 'Needs review' :
    run.status === 'planned' ? 'Awaiting approval' : run.status;
  return <span className="eng-status" data-state={label}>{label}</span>;
}

function Steps({ plan, run }: { plan: Plan; run?: Run }) {
  return <ol className="eng-steps">
    {plan.steps.map(step => {
      const check = run?.checks.find(c => c.key === step.key);
      const progress = run?.progress?.[step.key];
      const Icon = !check ? CircleDashed : check.advice ? CircleAlert : CheckCircle2;
      return <li key={step.key} data-tone={!check ? 'pending' : check.advice ? 'warn' : 'ok'}>
        <Icon size={18} aria-hidden />
        <div>
          <div className="eng-line"><strong>{step.name}</strong><small>{step.scope}</small>
            {check?.change && <b className="eng-change">{check.change}</b>}</div>
          <div className="muted small">{step.description}</div>
          {!!step.dependsOn?.length && <div className="small">Requires verified project evidence</div>}
          {step.evidence && <small>Evidence · {step.evidence}</small>}
          {progress && <div className="eng-progress small">
            <strong>{progress.status}</strong> · {progress.attempts}/{run?.schedule?.maxAttempts} attempts
            {progress.lastError && ' · Previous attempt · ' + progress.lastError}
            {progress.retryAt && ' · Next attempt ' + date(progress.retryAt)}
            {progress.ended && ' · ' + date(progress.ended)}
          </div>}
          {check && <>
            <p><strong>{check.summary}</strong> · {check.verified ? 'Checked' : 'Unverified'}</p>
            {check.advice && <p className="eng-warning">{check.advice} <a href={link[step.key]}>Open {step.name}</a></p>}
            {check.citations.map((cid, i) => <EvidenceLink key={cid} citation={cid} label={'Source ' + (i + 1)} />)}
          </>}
        </div>
      </li>;
    })}
  </ol>;
}

export default function Engines() {
  const { auto } = useAdmin();
  const [data, setData] = useState<Dashboard>();
  const [error, setError] = useState('');
  const [guided, setGuided] = useState(false);
  const [objective, setObjective] = useState('release');
  const [project, setProject] = useState('');
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [approving, setApproving] = useState(false);
  const accept = useCallback((value: Dashboard) => {
    setData(prev => !prev || value.version >= prev.version ? value : prev);
  }, []);
  const refresh = useCallback(async () => {
    try {
      accept(await api<Dashboard>('/api/engines'));
    } catch (e) { setError((e as Error).message); }
  }, [accept]);
  const running = data?.runs.find(r => r.status === 'running');
  const reviewingRun = data?.runs.find(reviewing);
  const queued = data?.runs.filter(r => r.status === 'queued') || [];
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    if (!auto && !approving && !running && !reviewingRun && !queued.length) return;
    const timer = setInterval(refresh, approving || running || reviewingRun ? 1500 : queued.length ? 4000 : 15000);
    return () => clearInterval(timer);
  }, [auto, approving, running?.id, reviewingRun?.id, queued.length, refresh]);

  if (!data) return <div className="panel panel-body" role="status">
    {error || 'Loading inspections…'} {error && <button className="btn" onClick={refresh}>Retry</button>}
  </div>;
  const run = data.runs.find(r => r.id === selected) || reviewingRun || running || data.runs[0];
  const choice = data.projects.includes(project) ? project : '';
  const forecastFor = (project: string, objective: string) =>
    data.learning?.groups.find(g => g.available && g.project === project && g.objective === objective)?.forecast;
  const upcoming = !guided && !data.paused && choice && forecastFor(choice, objective);
  const frozen = run && forecastFor(run.project, run.objective);
  const plan = run?.plan || data.objectives[objective];
  const errors = run && issues(run);
  const current = data.baselines.find(b => b.project === run?.project && b.objective === run?.objective);
  const waiting = data.runs.filter(r => r.status === 'planned').length;
  const concluded = data.runs.filter(r => r.status === 'verified');
  const locked = busy || (approving && !running);

  async function act(command: Action, id = '', goal = '', schedule?: Schedule) {
    const action = typeof command === 'string' ? command : command.action;
    setError('');
    const approvingNow = action === 'approve';
    const setPending = approvingNow ? setApproving : setBusy;
    setPending(true);
    try {
      const body = typeof command !== 'string' ? { ...command, id, version: data.version } : action === 'compose' ? { action, project: choice, objective: id, goal, version: data.version } :
        action === 'plan' ? { action, project: choice, objective, version: data.version } :
        { action, id, version: data.version, schedule };
      const next = await api<Dashboard>('/api/engines', { method: 'POST', body });
      accept(next);
      if (['plan', 'repeat', 'followup', 'compose', 'replan', 'handoff'].includes(action)) setSelected(next.runs[0].id);
      if (action === 'compose') setGuided(false);
    } catch (e) {
      setError((e as Error).message);
      await refresh();
    } finally { setPending(false); }
  }

  const indicators = [
    { icon: BrainCircuit, name: 'DnyanBrain', value: run?.checks.find(c => c.key === 'memory')?.summary || (run && !run.plan.query ? 'Outside this plan' : 'No evidence checked') },
    { icon: ListChecks, name: 'Reasoning', value: waiting + ' awaiting approval' },
    { icon: Workflow, name: 'Orchestrator', value: [reviewingRun && 'Team review · ' + short(reviewingRun.id), running && 'Running · ' + short(running.id), queued.length ? queued.length + ' queued' : ''].filter(Boolean).join(' · ') || 'Idle' },
    { icon: History, name: 'Learning', value: data.learning?.groups.length ? data.learning.groups.reduce((sum,g)=>sum+g.cases.length,0) + ' retained cases' : data.baselines.length + ' saved baselines' },
    { icon: ShieldCheck, name: 'Governance', value: data.paused ? 'Inspections paused' : 'Approval required' },
  ];
  return <div className="engines">
    <div className="eng-strip">
      {indicators.map(({icon: Icon, name, value}) => <div key={name}>
        <div className="eng-line"><Icon size={16} aria-hidden />{name}</div><strong>{value}</strong>
      </div>)}
    </div>
    <section className="panel">
      <div className="panel-head"><h2>New inspection</h2>
        <div className="btn-row">
          <button className="btn small" onClick={() => { setError(''); void refresh(); }}><RefreshCw size={14}/> Refresh</button>
          <button className="btn small" disabled={locked} onClick={() => act(data.paused ? 'resume' : 'pause')}>
            {data.paused ? <Play size={14}/> : <Pause size={14}/>}
            {data.paused ? 'Resume inspections' : reviewingRun ? 'Pause and cancel runs and reviews' : queued.length ? 'Pause and cancel all runs' : running ? 'Pause and cancel run' : 'Pause inspections'}
          </button>
        </div>
      </div>
      <div className="panel-body">
        <div className="eng-modes btn-row">
          <button className="btn small" aria-pressed={!guided} onClick={() => setGuided(false)}>Templates</button>
          <button className="btn small" aria-pressed={guided} onClick={() => setGuided(true)}>Plan from a goal</button>
        </div>
        <div className="eng-form">
          <label>Project<select value={choice} onChange={e => setProject(e.target.value)}>
            <option value="">Choose a project</option>
            {data.projects.map(p => <option key={p}>{p}</option>)}
          </select></label>
          {!guided && <><label>Objective<select value={objective} onChange={e => setObjective(e.target.value)}>
            {Object.entries(data.objectives).map(([key, p]) => <option key={key} value={key}>{p.title}</option>)}
          </select></label>
          <button className="btn primary" disabled={!choice || locked} onClick={() => act('plan')}>Create plan</button></>}
        </div>
        {upcoming && <ForecastNotice forecast={upcoming}/>}
        {guided && <GoalPlanner key={choice + '/' + (data.advisor?.target || '')} project={choice} advisor={data.advisor}
          locked={locked} paused={data.paused} onChoose={(goal, key) => act('compose', key, goal)}/>}
        <p className="small muted">Read-only · One inspection at a time · {data.budget}s for immediate runs · No deployment or repair</p>
        {!data.projects.length && <p>No projects available. <a href="#config">Add one in Config</a></p>}
        {data.paused && <p className="eng-warning" role="status">Approvals paused. Other services and Autopilot are unaffected.</p>}
        {error && <p role="alert">{error}</p>}
      </div>
    </section>
    {(!guided || run) && <div className="eng-grid">
      <section className="panel eng-detail">
        <div className="panel-head">
          <div><div className="eng-overline">{run ? run.project + ' · ' + short(run.id) : 'Plan preview'}</div>
            <h2>{plan.title}</h2></div>
          {run && <Status run={run}/>}
        </div>
        <div className="panel-body" key={run?.id || objective}>
          {run?.followup && <p>Flagged checks from baseline {short(run.followup)} and their prerequisites.</p>}
          {run?.retry && <p>{run.retry.review ? 'Team recheck' : 'Unresolved checks'} from {short(run.retry.parent)} and their prerequisites.
            {run.retry.review && data.runs.some(r=>r.id===run.retry?.parent) && <button className="btn small" onClick={()=>setSelected(run.retry!.parent)}>View review</button>}</p>}
          {plan.strategy && <p><strong>{plan.strategy}</strong> · {plan.reason}</p>}
          {plan.query && <div className="eng-line"><BrainCircuit size={16}/><strong>Project search</strong> “{plan.query}”</div>}
          {run?.schedule && <div className="eng-schedule">
            <div className="eng-line"><strong>Background inspection</strong><small>{run.schedule.priority} priority · Approved by {run.schedule.actor}</small></div>
            <p className="small">Eligible {date(run.schedule.readyAt)} · Deadline {date(run.schedule.expires)}</p>
            <p className="small">{run.schedule.stepSeconds}s per attempt · Up to {run.schedule.maxAttempts} attempts per step</p>
            <progress aria-label="Steps completed" value={run.checks.length} max={plan.steps.length}/>
            <small>{run.checks.length} of {plan.steps.length} steps recorded</small>
          </div>}
          {frozen && <ForecastNotice forecast={frozen} id={run.id}/>}
          {run && !run.ended && data.learning && <LearningNotice run={run} data={data.learning} paused={data.paused} locked={locked} send={act}/>}
          <Steps plan={plan} run={run}/>
          {run?.assessment && <section className="eng-conclusion">
            <strong>{run.assessment.decision}</strong>
            {run.assessment.next.map(c => <p key={c.key}>{c.name} · {c.action}</p>)}
            <p className="small muted">{run.assessment.limit}</p>
          </section>}
          {run?.ended && data.learning && <LearningNotice run={run} data={data.learning} paused={data.paused} locked={locked} send={act}/>}
          {run?.reviewFacts && <TeamReview run={run} advisor={data.advisor} disabled={locked || data.paused || !data.projects.includes(run.project)}
            teamBusy={!!reviewingRun} send={command=>act(command, run.id)}
            openChild={data.runs.some(r=>r.id===run.review?.child) ? ()=>setSelected(run.review!.child!) : undefined}/>}
          {!run && <p className="muted">Choose a project and create a plan to review it before any checks run.</p>}
          {run && <>
            <div role="status">
              {run.status === 'queued' && <p>Waiting for the start time and an available worker. You can close this tab.</p>}
              {run.status === 'running' && <p>Checking sources. Cancelling discards results from in-flight reads.</p>}
              {run.status === 'failed' && <p className="eng-warning">Inspection incomplete{run.reason ? ' · ' + run.reason : ''}. No baseline saved.</p>}
              {run.status === 'verified' && <p>{errors ? errors + ' check(s) need review.' : 'All observations checked.'} Verify relevance before using these results. This is not release approval.</p>}
              <p className="muted small">{run.ended ? 'Finished ' + date(run.ended) : 'Created ' + date(run.created)}
                {run.comparedTo && ' · Compared with ' + short(run.comparedTo)}</p>
            </div>
            <div className="btn-row">
              {run.status === 'planned' && <button className="btn primary" disabled={locked || approving || !!running || data.paused || !data.projects.includes(run.project)} onClick={() => act('approve', run.id)}>
                <Play size={15}/> Approve and run
              </button>}
              {['planned','queued','running'].includes(run.status) ?
                <button className="btn danger" disabled={locked} onClick={() => act('cancel', run.id)}>Cancel {run.status === 'planned' ? 'plan' : 'run'}</button> :
                <button className="btn" disabled={locked || !data.projects.includes(run.project)} onClick={() => act('repeat', run.id)}>Plan again</button>}
              {!!run.assessment?.next.length && !run.followup && <button className="btn" disabled={locked || !data.projects.includes(run.project)} onClick={() => act('replan', run.id)}>Replan unresolved checks</button>}
              {run.status === 'verified' && !run.followup && !run.retry && !current && <button className="btn" disabled={locked || !data.projects.includes(run.project)} onClick={() => act('save', run.id)}>Save reviewed baseline</button>}
              {current && <span className="small muted">Baseline · {short(current.id)}</span>}
            </div>
            {run.status === 'planned' && <BackgroundApproval disabled={locked || data.paused || !data.projects.includes(run.project)}
              approve={schedule => act('queue', run.id, '', schedule)}/>}
          </>}
        </div>
      </section>
      <section className="panel eng-history">
        <div className="panel-head"><h2>Inspections</h2><small>{concluded.length} verified / {data.runs.length} total</small></div>
        <div className="eng-scroll">
          {!run && <div className="panel-body muted">Plans and results will appear here.</div>}
          {data.runs.map(item => <button key={item.id} aria-pressed={item.id === run.id} onClick={() => setSelected(item.id)}>
            <div className="eng-line"><strong>{item.project}</strong><Status run={item}/></div>
            <div>{item.plan.title}</div>
            {item.review && <small>Team review · {item.review.status}</small>}
            {item.schedule && <div className="small">{item.schedule.priority} priority · {item.status === 'queued'
              ? 'Eligible ' + date(item.schedule.readyAt) : item.checks.length + '/' + item.plan.steps.length + ' recorded'}</div>}
            <small>{date(item.created)} · {short(item.id)}</small>
          </button>)}
        </div>
      </section>
    </div>}
    {data.learning && <LearningPanel data={data.learning} paused={data.paused} locked={locked} runs={data.runs} send={act}/>}
    <section className="panel">
      <div className="panel-head"><h2>Learning · reviewed baselines</h2></div>
      <div className="panel-body">
        <div className="muted small">New runs compare against the baseline for the same project and objective. Withdraw it to stop future comparisons.</div>
        {data.baselines.map(b => <div className="eng-row" key={b.id}>
          <div><strong>{b.project} · {b.title || data.objectives[b.objective]?.title}</strong><br/><small>{date(b.at)} · {short(b.id)}</small></div>
          <div className="btn-row">
            {b.flagged.length > 0 && <>
              <small>Flagged · {b.flagged.join(', ')}</small>
              <button className="btn small" disabled={locked || !data.projects.includes(b.project)} onClick={() => act('followup', b.id)}>Plan follow-up</button>
            </>}
            <button className="btn small" disabled={locked} onClick={() => act('withdraw', b.id)}>Withdraw baseline</button>
          </div>
        </div>)}
      </div>
    </section>
    <details className="panel panel-body"><summary>Governance · recent decisions ({data.events.length})</summary>
      <div className="eng-scroll">{data.events.map((event,i) => <div key={i} className="eng-row">
        <strong>{event.action} {short(event.id)}</strong><span>{event.actor} · {date(event.at)}</span>
      </div>)}</div>
    </details>
  </div>;
}
