'use client';
// Autopilot → Scheduled work: what Dnyan AI is watching, what it will do later, and how every run went.
// Reading order: one line that says if all is well, then "Watching now", "Coming up", and the activity feed.
// See docs/smart-scheduling-poc-poa.md
import { useState, type ReactNode } from 'react';
import { MessageCircle, AlertTriangle, CalendarClock, CheckCircle2, Clock, Info, Pause, Play, PlayCircle, RotateCcw, X, XCircle } from 'lucide-react';
import { api } from '@/lib/api';
import { ago, cx } from '@/lib/format';
import { Body, Btn, Empty, Panel, Pill, useUi } from '@/components/ui';

import { AutopilotPage, Metrics } from './AutopilotLayout';

const OPEN = ['queued', 'running', 'retrying'];
const VERDICT: Record<string, [string, string]> = {
  ok: ['ok', 'All fine'], changed: ['info', 'Changed'], problem: ['bad', 'Problem'], done: ['ok', 'Done'], unknown: ['', 'Reported'],
};
const STATUS: Record<string, [string, string]> = {
  uncertain: ['warn', 'Delivery unconfirmed'], fallback: ['warn', 'Fallback sent'],
  completed: ['ok', 'Completed'], failed: ['bad', 'Failed'], missed: ['warn', 'Missed'], skipped: ['warn', 'Skipped'], stopped: ['', 'Stopped'],
  interrupted: ['warn', 'Interrupted'], timeout: ['warn', 'Timed out'], cancelled: ['', 'Cancelled'],
  queued: ['info', 'Waiting for a slot'], running: ['info', 'Running'], retrying: ['warn', 'Retrying soon'], 'needs-input': ['warn', 'Needs an answer'],
};
const ENDED: Record<string, [string, string]> = {
  uncertain: ['warn', 'Delivery unconfirmed'], fallback: ['warn', 'Fallback sent'], running: ['info', 'Running'],
  failed: ['bad', 'Failed'],
  completed: ['ok', 'Ran'], 'window-ended': ['ok', 'Time over'], 'condition-met': ['ok', 'Finished early'], cancelled: ['', 'Cancelled'], missed: ['warn', 'Missed'],
};
const resultOf = (r: any): [string, string] => r.scheduler === 't3' && r.status === 'completed'
  ? ['info', 'Launched · outcome unverified'] : (r.status === 'completed' && VERDICT[r.verdict]) || STATUS[r.status] || ['', r.status];

const EXAMPLES: [string, string][] = [
  ['dnyan assess #A1B2C3D4E5 in 10 minutes', 'Owner only. Use a mention reference from Group assessments within 24 hours. The report goes only to verified WhatsApp Self.'],
  ['monitor staging for 30 min', 'Checks every 5 min. Messages you for the first check, any change, and a final summary.'],
  ['check every 15 min till 6pm if the site is up', 'Same, with your interval and end time.'],
  ['at 6pm monitor the deploy for 1 hour', 'A monitor that starts later.'],
  ['start working on this at 3pm', 'Waits, then works on what you were just discussing.'],
  ['tonight run the tests', 'Runs once at 22:00. "tomorrow 9am", "monday 10am", "15 dec" work too.'],
  ['remind me at 6pm to call Akshay', 'Just sends you the reminder. No AI run.'],
  ['schedule every day at 9am check disk', 'Repeats until you cancel it. Also "every monday", "every 3 hours".'],
  ['kal subah 10 baje backup check karna', 'Hindi / Marathi: the AI reads it and books it.'],
  ['schedules · stop monitoring · unschedule 4', 'See or cancel.'],
  ['run schedule 4 · pause monitor 4 · reschedule 4 to 6pm', 'Change one.'],
];

/* ---------- words ---------- */
const clockTime = (t: number) => new Date(t).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
function dayName(t: number) {
  const midnight = (x: number) => new Date(x).setHours(0, 0, 0, 0);
  const d = Math.round((midnight(t) - midnight(Date.now())) / 86_400_000);
  return d === 0 ? 'Today' : d === 1 ? 'Tomorrow' : d === -1 ? 'Yesterday' : new Date(t).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
}
function inTime(ts: number) {
  const m = Math.round((ts - Date.now()) / 60000);
  if (m <= 0) return 'now';
  if (m < 60) return `in ${m} min`;
  if (m < 36 * 60) return `in ${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
  return `in ${Math.round(m / 1440)} days`;
}
const every = (ms: number) => { const m = Math.round(ms / 60000); return m >= 60 && m % 60 === 0 ? `every ${m / 60} h` : `every ${m} min`; };
const many = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

// the AI writes long instructions for itself; the heading only needs to say what the job is about
function titleOf(task: string) {
  let t = String(task || '').replace(/\([^()]*\)/g, '').replace(/`/g, '').replace(/[ \t]+/g, ' ').trim();
  t = t.split(/:\s|\.\s|;\s|\s+via\s|\s+using\s|\s+with wacli\b|\n/)[0].trim();
  // a cut can leave a dangling "and" or "with" at the end
  while (/([.,:;]|\s(and|or|with|for|from|to|of|the|at|on|in|by))$/i.test(t)) t = t.replace(/([.,:;]|\s(and|or|with|for|from|to|of|the|at|on|in|by))$/i, '').trim();
  if (t.length > 72) t = t.slice(0, 72).replace(/\s+\S*$/, '') + '…';
  return t ? t[0].toUpperCase() + t.slice(1) : 'Untitled job';
}
const isT3 = (job: any) => job.scheduler === 't3';
const originLabel = (job: any) => isT3(job) ? 'T3 Code' : 'DnyanAI Bridge';
const context = (job: any) => isT3(job) ? 'T3 Code · Read only' : ['DnyanAI Bridge', job.chatName, '#' + job.id].filter(Boolean).join(' · ');
const howOften = (j: any) => j.kind === 'monitor' ? `Checks ${every(j.everyMs)} until ${clockTime(j.until)}` : j.kind === 'reminder' ? 'Reminder' : j.repeat === 'once' ? 'Runs once' : j.plan;

// `backticks` become code, so commands and addresses stand apart from the sentence around them
const Rich = ({ text }: { text: string }) => <>{String(text || '').split(/`([^`]*)`/).map((p, i) => (i % 2 ? <code key={i}>{p}</code> : p))}</>;
// long instructions as short lines: one per sentence or numbered step
function Instructions({ text }: { text: string }) {
  const lines = String(text || '').split(/\n+|(?<=[.;])\s+(?=[A-Z])|\s+(?=\d\)\s)/).map(s => s.trim()).filter(Boolean);
  return <ul className="sc-steps">{lines.map((l, i) => <li key={i}><Rich text={l} /></li>)}</ul>;
}
const ToneIcon = ({ tone, size = 16 }: { tone: string; size?: number }) => {
  const I = tone === 'ok' ? CheckCircle2 : tone === 'bad' ? XCircle : tone === 'warn' ? AlertTriangle : tone === 'info' ? Info : Clock;
  return <I size={size} className={cx('sc-ico', tone)} aria-hidden />;
};

// elapsed part of a monitor's window, with one mark per check
function Window({ job, runs }: { job: any; runs: any[] }) {
  const span = Math.max(1, job.until - job.startAt);
  const pos = (t: number) => Math.min(100, Math.max(0, ((t - job.startAt) / span) * 100));
  const total = Math.floor(span / Math.max(1, job.everyMs)) + 1;
  return (
    <div className="sc-progress">
      <div className="sc-progress-top">
        <span>{job.paused ? 'Paused' : job.startAt > Date.now() ? <>Starts <strong>{inTime(job.startAt)}</strong></> : <>Next check <strong>{inTime(job.at)}</strong></>}</span>
        <span className="muted">{job.checks} of about {total} checks done</span>
      </div>
      <div className="sc-track" role="img" aria-label={`${Math.round(pos(Date.now()))}% of the monitoring period has passed`}>
        <div className="sc-fill" style={{ width: `${pos(Date.now())}%` }} />
        {runs.map(r => <i key={r.key} className={cx('sc-mark', resultOf(r)[0])} style={{ left: `${pos(r.dueAt)}%` }} title={`${clockTime(r.dueAt)} · ${resultOf(r)[1]}`} />)}
      </div>
      <div className="sc-progress-ends"><span>{clockTime(job.startAt)}</span><span>{clockTime(job.until)}</span></div>
    </div>
  );
}

export default function Schedules({ data, error, reload, switcher }: { data: any; error: string; reload: () => void; switcher: ReactNode }) {
  const { act, confirm, modal } = useUi();
  const [tab, setTab] = useState('runs');
  const [source, setSource] = useState('all');

  if (!data) return <AutopilotPage title="Scheduled work" switcher={switcher} reload={reload}>
    <Empty>{error || 'Loading schedules…'}</Empty>
  </AutopilotPage>;

  const matches = (j: any) => source === 'all' || (source === 't3' ? isT3(j) : !isT3(j));
  const active: any[] = data.active.filter(matches), runs: any[] = data.runs.filter(matches), done: any[] = data.done.filter(matches);
  const openRuns = runs.filter(r => OPEN.includes(r.status));
  const watching = active.filter(j => j.kind === 'monitor').sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity));
  const later = active.filter(j => j.kind !== 'monitor').sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity));
  const next = active.filter(j => !j.paused && j.at).sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity))[0];
  const day = runs.filter(r => Date.now() - (r.endedAt || r.dueAt) < 86_400_000);
  const bad = day.filter(r => ['failed', 'missed', 'skipped', 'uncertain', 'fallback', 'denied'].includes(r.status) || r.verdict === 'problem');
  // a one-time job leaves the active list the moment it starts: keep showing it while it runs
  const inFlight = openRuns.filter(r => !active.some(j => j.id === r.id));
  const feed = runs.slice(0, 80).reduce((groups: [string, any[]][], r) => {
    const d = dayName(r.dueAt), last = groups[groups.length - 1];
    if (last && last[0] === d) last[1].push(r); else groups.push([d, [r]]);
    return groups;
  }, []);

  const change = async (j: any, action: string, ok: string) => {
    if (isT3(j)) return;
    if (action === 'cancel' && !(await confirm(`Cancel “${titleOf(j.task)}”?`, <>It will not run again.</>, 'Cancel it', true))) return;
    await act(() => api('/api/schedules/action', { method: 'POST', body: { id: j.id, action } }), ok);
    reload();
  };
  const details = (r: any) => modal(titleOf(r.task), (
    <div className="sc-detail">
      <p><Pill tone={resultOf(r)[0]}>{resultOf(r)[1]}</Pill> <span className="muted">{dayName(r.dueAt)} {clockTime(r.dueAt)}{r.manual ? ' · run by you' : ''}{r.check ? ` · check ${r.check}` : ''} · {context(r)}</span></p>
      {isT3(r) && <p className="muted small">T3 reports scheduler activity. WhatsApp delivery is not verified here.</p>}
      {r.model && <p>Model · {r.model}</p>}
      {r.summary && <><h4>What happened</h4><p className="sc-text"><Rich text={r.summary} /></p></>}
      <h4>{isT3(r) ? 'Task title' : 'What it was asked to do'}</h4>
      <Instructions text={r.task} />
      {r.attempt > 1 && <p className="muted small">Took {r.attempt} attempts.</p>}
    </div>
  ));

  // the parts every job shows: the full instructions on request, and the buttons
  const more = (j: any) => isT3(j) ? <p className="muted small">Manage in T3 Code · {j.runCount} total runs</p> : (
    <details className="sc-more">
      <summary>{j.kind === 'monitor' ? 'What it checks' : j.kind === 'reminder' ? 'The reminder' : 'What it will do'}</summary>
      <Instructions text={j.task} />
      {j.said && <p className="sc-said">You said: “{j.said}”</p>}
      <p className="muted small">{j.source === 'ai' ? 'Booked by the AI' : `Booked by ${j.who}`} {ago(j.createdAt)} · {j.project} · {j.plan}{j.kind === 'monitor' ? ' · read-only' : ''}</p>
    </details>
  );
  const buttons = (j: any, running: boolean) => !isT3(j) && (
    <div className="sc-actions">
      <Btn className="ghost small" disabled={running} onClick={() => change(j, 'run', `#${j.id} started`)}><Play size={14} />Run now</Btn>
      {j.paused
        ? <Btn className="small primary" onClick={() => change(j, 'resume', `#${j.id} resumed`)}><PlayCircle size={14} />Resume</Btn>
        : <Btn className="ghost small" onClick={() => change(j, 'pause', `#${j.id} paused`)}><Pause size={14} />Pause</Btn>}
      <Btn className="ghost small sc-cancel" onClick={() => change(j, 'cancel', `#${j.id} cancelled`)}><X size={14} />Cancel</Btn>
    </div>
  );
  const isRunning = (j: any) => openRuns.some(r => r.id === j.id);

  return (
    <AutopilotPage switcher={switcher} title="Scheduled work" reload={reload}
      description={next ? `Next · ${titleOf(next.task)} · ${inTime(next.at)}` : active.length && active.every(j => j.paused) ? 'All scheduled jobs are paused.' : 'DnyanAI Bridge and T3 Code schedules.'}
      status={bad.length ? <Pill tone="warn">{many(bad.length,'run')} to review</Pill> : openRuns.length ? <Pill tone="info">{openRuns.length} in progress</Pill> : null}>
      <div className="btn-row">
        <div className="seg pg-tabs" role="group" aria-label="Scheduler">
          {Object.entries({all:'All', bridge:'DnyanAI Bridge', t3:'T3 Code'}).map(([key, label]) =>
            <button key={key} aria-pressed={source === key} className={source === key ? 'on' : ''} onClick={() => setSource(key)}>{label}</button>)}
        </div>
        {source !== 'bridge' && <span className="muted small">T3 Code · Read only · Latest launch per retained task</span>}
      </div>
      {data.unavailable?.map((name: string) => <p className="pilot-notice" role="alert" key={name}>{name} schedules unavailable.</p>)}
      {error && <p className="pilot-notice" role="alert">{error}</p>}
      <Metrics items={[
        {name:'Monitors', value:watching.length},
        {name:'Upcoming jobs', value:later.filter(j => !j.paused && j.at).length, tone:'violet'},
        {name:'Runs in 24 hours', value:day.length, tone:'ok'},
        {name:'Needs review', value:bad.length, tone:bad.length ? 'warn' : 'ok'},
      ]}/>
      <div className="pilot-schedule sc-fit">
      <Panel className="sc-active" title={<h2 className="qtitle"><CalendarClock size={17} /> Planned work</h2>}>
        <Body>
          {!active.length && !inFlight.length && source === 't3' && <Empty>No planned T3 Code tasks.</Empty>}
          {!active.length && !inFlight.length && source !== 't3' && <div className="pilot-setup">
            <span className="pilot-icon" data-tone="violet"><MessageCircle size={23} /></span>
            <h3>Schedule a job from WhatsApp</h3>
            <p>No jobs are planned. Send a request like one of these to DnyanAI.</p>
            <dl>{[['Monitor','Monitor the site for 1 hour'], ['Reminder','Remind me at 6pm to check the backup'], ['Recurring task','Schedule every day at 9am check disk']].map(([name, example]) =>
              <div key={name}><dt>{name}</dt><dd>{example}</dd></div>)}</dl>
            <button type="button" onClick={() => {
              setTab('help');
              document.getElementById('schedule-help')?.scrollIntoView({block:'nearest'});
            }}>See all examples →</button>
          </div>}

          {(watching.length > 0 || inFlight.length > 0) && <h3 className="sc-h">Watching now</h3>}
          {inFlight.map(r => (
            <article key={r.key} className="sc-card info">
              <header><h4>{titleOf(r.task)}</h4><Pill tone={resultOf(r)[0]}>{resultOf(r)[1]}</Pill></header>
              <p className="sc-meta">{context(r)}</p>
            </article>
          ))}
          {watching.map(j => {
            const running = isRunning(j), problem = j.lastVerdict === 'problem';
            const tone = problem ? 'bad' : j.paused ? 'warn' : 'ok';
            return (
              <article key={j.id} className={cx('sc-card', tone)}>
                <header>
                  <h4>{titleOf(j.task)}</h4>
                  <Pill tone={running ? 'info' : tone}>{j.paused ? 'Paused' : running ? 'Checking now' : problem ? 'Problem' : j.startAt > Date.now() ? 'Starts soon' : 'Watching'}</Pill>
                </header>
                <p className="sc-meta">{howOften(j)} · {context(j)}</p>
                {j.pausedWhy && <p className="small">Paused because {j.pausedWhy}.</p>}
                {j.lastSummary && <div className={cx('sc-latest', VERDICT[j.lastVerdict]?.[0])}>
                  <ToneIcon tone={VERDICT[j.lastVerdict]?.[0] ?? ''} size={18} />
                  <div>
                    <strong>{VERDICT[j.lastVerdict]?.[1] ?? j.lastStatus}</strong> <span className="muted small">last check {ago(j.lastRunAt)}</span>
                    <p><Rich text={j.lastSummary} /></p>
                  </div>
                </div>}
                <Window job={j} runs={runs.filter(r => r.id === j.id)} />
                {more(j)}
                {buttons(j, running)}
              </article>
            );
          })}

          {later.length > 0 && <h3 className="sc-h">Coming up</h3>}
          {later.map(j => {
            const running = isRunning(j);
            return (
              <article key={j.id} className={cx('sc-card sc-later', j.paused && 'warn')}>
                <div className="sc-at">
                  <strong>{j.at ? clockTime(j.at) : '—'}</strong>
                  <span>{j.at ? dayName(j.at) : ''}</span>
                  <small>{j.paused ? 'paused' : running ? 'running now' : j.at ? inTime(j.at) : 'waiting'}</small>
                </div>
                <div className="sc-later-body">
                  <header><h4>{titleOf(j.task)}</h4>{j.paused ? <Pill tone="warn">Paused</Pill> : running ? <Pill tone="info">Running now</Pill> : null}</header>
                  <p className="sc-meta">{howOften(j)} · {context(j)}</p>
                  {j.pausedWhy && <p className="small">Paused because {j.pausedWhy}.</p>}
                  {j.capacityCheck && <p className="warnc">Waiting for quota · Next check {clockTime(j.capacityCheck)}</p>}
                  {j.lastSummary && <p className="sc-meta">Last time: <Rich text={j.lastSummary} /></p>}
                  {more(j)}
                  {buttons(j, running)}
                </div>
              </article>
            );
          })}
        </Body>
      </Panel>

      <Panel className="sc-side" title={<div className="seg pg-tabs ap-tabs" role="tablist" aria-label="Schedule history and help">
        {([['runs', 'Activity', runs.length], ['done', 'Finished', done.length], ['help', 'How to ask', null]] as [string, string, number | null][]).map(([k, l, n]) =>
          <button key={k} id={k === "help" ? "schedule-help" : undefined} role="tab" aria-selected={tab === k} className={cx(tab === k && 'on')} onClick={() => setTab(k)}>{l}{n != null && <span className="ap-count">{n}</span>}</button>)}
      </div>}>
        <Body>
          {tab === 'runs' && (runs.length ? feed.map(([label, list]) => (
            <section key={label}>
              <h3 className="sc-h">{label}</h3>
              <ol className="sc-feed">{list.map(r => {
                const [tone, result] = resultOf(r);
                return <li key={r.key}>
                  <button type="button" onClick={() => details(r)}>
                    <ToneIcon tone={tone} size={18} />
                    <span className="sc-feed-main">
                      <span className="sc-feed-top"><strong>{titleOf(r.task)}</strong><time>{clockTime(r.dueAt)}</time></span>
                      <span className="sc-feed-sum">{r.summary ? <Rich text={r.summary} /> : result}</span>
                      <small>{originLabel(r)} · {result}{r.check ? ` · check ${r.check}` : ''}{!isT3(r) && ` · #${r.id}`}</small>
                    </span>
                  </button>
                </li>;
              })}</ol>
            </section>
          )) : <Empty>No runs yet. Each time something runs it is listed here.</Empty>)}

          {tab === 'done' && (done.length ? done.map(j => (
            <article key={j.id + '-' + j.endedAt} className="sc-card sc-done">
              <header><h4>{titleOf(j.task)}</h4><Pill tone={isT3(j) ? resultOf(j)[0] : ENDED[j.endReason]?.[0] ?? ''}>{isT3(j) ? resultOf(j)[1] : ENDED[j.endReason]?.[1] ?? j.endReason}</Pill></header>
              <p className="sc-meta">Ended {ago(j.endedAt)} · {context(j)}</p>
              {j.lastSummary && <p className="sc-text"><Rich text={j.lastSummary} /></p>}
              {!isT3(j) && j.kind !== 'assessment' && <div className="sc-actions"><Btn className="ghost small" onClick={() => change(j, 'run', `#${j.id} started again`)}><RotateCcw size={14} />Run again</Btn></div>}
            </article>
          )) : <Empty>Nothing has finished yet.</Empty>)}

          {tab === 'help' && <>
            <p className="muted small">Send any of these on WhatsApp.</p>
            <dl className="sc-help">{EXAMPLES.map(([q, a]) => <div key={q}><dt><code>{q}</code></dt><dd>{a}</dd></div>)}</dl>
          </>}
        </Body>
      </Panel>
      </div>
    </AutopilotPage>
  );
}
