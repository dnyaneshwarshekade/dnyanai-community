'use client';
import { useCallback, useEffect, useState } from 'react';
import { Activity, CalendarClock, ScanLine, BellOff, Bell, Play, ShieldCheck, Radar, Check, X, Clock, Pause, PlayCircle, FileText, RotateCcw, Lightbulb } from 'lucide-react';
import { api } from '@/lib/api';
import { ago, cx, fmtTime } from '@/lib/format';
import { useAdmin } from '@/components/admin';
import Backup from './Backup';
import Notifications from './Notifications';
import { NightView } from './BrainNight';
import Schedules from '@/views/Schedules';
import GroupAssessments from '@/views/GroupAssessments';
import { Body, Btn, Empty, Panel, Pill, usePoll, useUi } from '@/components/ui';

import { AutopilotPage, Metrics } from './AutopilotLayout';
import './autopilot.css';

const pages = [
  ['scheduled', 'Schedules', CalendarClock],
  ['observability', 'WhatsApp groups', ScanLine],
  ['notifications', 'Notifications', Bell],
  ['health', 'Health & fixes', Activity],
  ['night', 'Night read', Clock],
  ['backup', 'Backup', ShieldCheck],
] as const;

const TONE: Record<string, string> = { crit: 'bad', warn: 'warn', info: 'info', ok: 'ok' };
const SEV_LABEL: Record<string, string> = { crit: 'Critical', warn: 'Warning', info: 'Info', ok: 'OK' };
const CHECK_LABEL: Record<string, string> = {
  'user-units': 'Bridge services', 'system-units': 'System services', containers: 'Docker containers', sites: 'Websites',
  resources: 'Disk · RAM · load', backup: 'Nightly backup', jobs: 'Agent jobs', journal: 'Error logs', certs: 'TLS certificates', github: 'GitHub Actions',
};

const P_TONE: Record<string, string> = {
  asked: 'warn', snoozed: '', approved: 'info', running: 'info', verifying: 'info', fixed: 'ok', failed: 'bad',
  rejected: '', expired: '', superseded: 'ok', info: 'warn', blocked: 'bad', drafting: '',
};
const L_TONE: Record<string, string> = { fixed: 'ok', 'fix-failed': 'bad', 'not-fixed': 'bad', rejected: 'warn' };
const fmtDur = (sec: number | null | undefined) => sec == null ? '–' : sec < 60 ? `${sec} s` : `${Math.round(sec / 60)} min`;
const ACTIVE = ['drafting', 'asked', 'snoozed', 'approved', 'running', 'verifying', 'info', 'blocked'];
const CLASS_LABEL: Record<string, string> = {
  restart_user_service: 'Restart a bridge service', restart_system_unit: 'Restart a system unit', restart_container: 'Start / restart a container',
  cert_renew: 'Renew TLS certificates', backup_rerun: 'Re-run the backup',
  code_change: 'Code change', config_change: 'Config change', nginx_change: 'nginx change', delete_data: 'Delete data', secrets: 'Touch secrets',
};

function ProposalDetails({ p }: { p: any }) {
  return (
    <div className="grid gap-3">
      <dl className="kv">
        <dt>Status</dt><dd>{p.status}</dd>
        <dt>Finding</dt><dd className="mono">{p.findingKey}</dd>
        {p.command && <><dt>Fix</dt><dd className="mono">{p.command}</dd></>}
        {p.expect && <><dt>Check after</dt><dd>{p.expect}</dd></>}
        {p.memoryHint && <><dt>Memory</dt><dd>{p.memoryHint}</dd></>}
        {p.diagnosis && <><dt>Suggested cause</dt><dd>{p.diagnosis}</dd></>}
        {p.rejectReason && <><dt>Reject reason</dt><dd>{p.rejectReason}</dd></>}
      </dl>
      {p.evidence && <div><div className="small muted mb-1">Evidence (redacted)</div><pre>{p.evidence}</pre></div>}
      {p.output && <div><div className="small muted mb-1">Command output</div><pre>{p.output}</pre></div>}
      <div><div className="small muted mb-1">History</div>
        <pre>{p.history.map((h: any) => `${fmtTime(h.at)}  ${h.event}${h.by ? '  (' + h.by + ')' : ''}`).join('\n')}</pre></div>
    </div>
  );
}

function Tabs({ value, onChange, tabs }: { value: string; onChange: (v: string) => void; tabs: [string, string, number | null][] }) {
  return (
    <div className="seg pg-tabs ap-tabs" role="tablist">
      {tabs.map(([k, l, n]) => (
        <button key={k} role="tab" aria-selected={value === k} className={cx(value === k && 'on')} onClick={() => onChange(k)}>
          {l}{n != null && <span className={cx('ap-count', n > 0 && 'has')}>{n}</span>}
        </button>
      ))}
    </div>
  );
}

function OperationsContent({view}: {view:string}) {
  const { auto } = useAdmin();
  const { act, confirm, modal } = useUi();
  const [snap, setSnap] = useState<any>(null);
  const [err, setErr] = useState('');
  const [qTab, setQTab] = useState('proposals');
  const [fTab, setFTab] = useState('open');
  const [mTab, setMTab] = useState('activity');
  const [sched, setSched] = useState<any>(null);
  const [schedErr, setSchedErr] = useState('');

  const load = useCallback(() => api('/api/autopilot').then(s => { setSnap(s); setErr(''); }).catch(e => setErr(e.message)), []);
  useEffect(() => { if(view === 'health') load(); }, [load,view]);
  usePoll(load, 10_000, auto && view === 'health');
  const loadSched = useCallback(() => api('/api/schedules').then(s => { setSched(s); setSchedErr(''); }).catch(e => setSchedErr(e.message)), []);
  useEffect(() => { if(view === 'scheduled') loadSched(); }, [loadSched,view]);
  usePoll(loadSched, 5000, auto && view === 'scheduled');

  const switcher = null;
  if (view === 'notifications') return <Notifications />;
  if (view === 'backup') return <Backup />;
  if (view === 'night') return <div className="pg br-fit"><NightView switcher="Night read" /></div>;
  if (view === 'observability') return <GroupAssessments auto={auto} switcher={switcher} />;
  if (view === 'scheduled') return <Schedules data={sched} error={schedErr} reload={loadSched} switcher={switcher} />;
  if (!snap) return <AutopilotPage switcher={switcher} title="Health & fixes" reload={load}><Empty>{err || 'Loading health…'}</Empty></AutopilotPage>;

  const checks = Object.entries(snap.checks || {}) as [string, any][];
  const passing = checks.filter(([, c]) => c.ok).length;
  const crit = snap.open.filter((f: any) => f.severity === 'crit').length;
  const warn = snap.open.filter((f: any) => f.severity === 'warn').length;
  const ap = snap.autopilot || { proposals: [], policy: {}, lessons: [], metrics: {}, ideas: {} };
  const metrics = ap.metrics || {};
  const lessons: any[] = ap.lessons || [];
  const ideasState = ap.ideas || { ideas: [] };
  const allIdeas: any[] = ideasState.ideas || [];
  const backlogIdeas = allIdeas.filter((i: any) => i.status === 'backlog');
  const pastIdeas = allIdeas.filter((i: any) => i.status !== 'backlog');
  const activeP = ap.proposals.filter((p: any) => ACTIVE.includes(p.status));
  const pastP = ap.proposals.filter((p: any) => !ACTIVE.includes(p.status));
  const decideIdea = async (i: any, decision: string) => {
    const extra: any = {};
    if (decision === 'dismiss') {
      const reason = window.prompt(`Why dismiss ${i.id}? (optional; remembered so it is not re-suggested)`, '');
      if (reason === null) return;
      extra.reason = reason;
    }
    await act(() => api('/api/autopilot/ideas/decide', { method: 'POST', body: { id: i.id, decision, ...extra } }), `${i.id}: ${decision}`);
    load();
  };
  const decide = async (p: any, decision: string, extra: any = {}) => {
    if (decision === 'approve' && !(await confirm(`Run the fix for ${p.id}?`, <>This runs <code>{p.command}</code>, then checks that {p.expect}.</>, 'Run fix'))) return;
    if (decision === 'reject') {
      const reason = window.prompt(`Why reject ${p.id}? (optional; the reason is remembered)`, '');
      if (reason === null) return;
      extra.reason = reason;
    }
    await act(() => api('/api/autopilot/decide', { method: 'POST', body: { id: p.id, decision, ...extra } }), `${p.id}: ${decision}`);
    load();
  };
  const mute = (key: string, minutes: number) =>
    act(() => api('/api/autopilot/mute', { method: 'POST', body: { key, minutes } }), minutes ? `Muted for ${minutes >= 60 ? minutes / 60 + ' h' : minutes + ' min'}` : 'Unmuted').then(load);

  const state = !ap.enabled ? 'Off' : ap.paused ? 'Paused' : 'Active';
  const info = [
    snap.intervalSeconds && `Checks every ${snap.intervalSeconds}s`,
    snap.lastRun && `Last run ${ago(snap.lastRun.at)}`,
    ap.enabled && ap.sentToday != null && `${ap.sentToday}/${ap.cap} messages today`,
  ].filter(Boolean).join(' · ');
  return (
    <AutopilotPage title="Health & fixes" switcher={switcher} reload={load}
      description={ap.enabled ? info || 'Monitor sensors, review findings and approve fixes.' : 'Observation only. Enable Autopilot in Config to receive proposals.'}
      status={<div className="btn-row">{!snap.enabled && <Pill tone="warn">Sensors disabled</Pill>}
        <Pill tone={state === 'Active' ? 'ok' : 'warn'}>{state}</Pill></div>}
      actions={ap.enabled && (ap.paused
          ? <Btn className="primary small" onClick={() => act(() => api('/api/autopilot/pause', { method: 'POST', body: { paused: false } }), 'Autopilot resumed').then(load)}><PlayCircle size={14} />Resume</Btn>
          : <Btn className="danger small" onClick={async () => { if (await confirm('Pause autopilot?', 'No new proposals and no fixes will run until you resume.', 'Pause', true)) act(() => api('/api/autopilot/pause', { method: 'POST', body: { paused: true } }), 'Autopilot paused').then(load); }}><Pause size={14} />Pause</Btn>)}>
      {err && <p className="pilot-notice" role="alert">Refresh failed. Showing the last available health check.</p>}
      <Metrics items={[
        {name:'Checks passing', value:checks.length ? `${passing}/${checks.length}` : '–', tone:checks.length && passing === checks.length ? 'ok' : 'info'},
        {name:'Critical', value:crit, tone:crit ? 'bad' : 'ok'},
        {name:'Warnings', value:warn, tone:warn ? 'warn' : 'ok'},
        {name:'Resolved', value:snap.resolved.length, tone:'violet'},
      ]}/>
      {Object.keys(metrics).length > 0 && <details className="pilot-performance">
        <summary>Fix performance & learning</summary>
        <dl>
          <div><dt>Approval rate</dt><dd>{metrics.approvalRate != null ? metrics.approvalRate+'%' : '–'} · {metrics.approvedCount || 0} approved, {metrics.rejected || 0} rejected</dd></div>
          <div><dt>Verified fixes</dt><dd>{metrics.verifiedFixRate != null ? metrics.verifiedFixRate+'%' : '–'} · {metrics.fixed || 0} fixed, {metrics.failed || 0} failed</dd></div>
          <div><dt>Average time to fix</dt><dd>{fmtDur(metrics.avgApproveToFixSec)} · {fmtDur(metrics.avgDetectToAskSec)} to request approval</dd></div>
          <div><dt>Learned patterns</dt><dd>{metrics.knownPatterns || 0} patterns · {metrics.lessonsCount || 0} lessons</dd></div>
        </dl>
      </details>}
      <div className="pilot-health">
      <Panel className="ap-queue" title={<h2 className="qtitle"><ShieldCheck size={17} /> Action queue</h2>}
        right={<span className="ap-tabs-right"><Tabs value={qTab} onChange={setQTab} tabs={[['proposals', 'Proposals', activeP.length], ['ideas', 'Ideas', backlogIdeas.length], ['history', 'History', pastP.length + pastIdeas.length]]} />
          {qTab === 'ideas' && <Btn className="small" onClick={async () => { const s = await act(() => api('/api/autopilot/ideas/review', { method: 'POST', body: {} }), 'Improvement review ran'); if (s) setSnap(s); }}><Lightbulb size={14} />Run review</Btn>}</span>}>
        {qTab === 'proposals' && <Body>
          {activeP.length ? <div className="runs">{activeP.map((p: any) => (
            <div key={p.id} className={cx('run', p.severity === 'crit' ? 'finding-crit' : 'finding-warn')}>
              <div className="run-head">
                <div className="run-meta">
                  <strong className="mono">{p.id}</strong>
                  <Pill tone={P_TONE[p.status]}>{p.status}</Pill>
                  <Pill tone={TONE[p.severity]} dot={false}>{SEV_LABEL[p.severity]}</Pill>
                  <span>{ago(p.createdAt)}</span>
                </div>
                <div className="btn-row">
                  <button className="btn ghost small" onClick={() => modal(`${p.id} · ${p.title}`, <ProposalDetails p={p} />)}><FileText size={14} />Details</button>
                  {['asked', 'snoozed'].includes(p.status) && p.command && <Btn className="primary small" onClick={() => decide(p, 'approve')}><Check size={14} />Approve</Btn>}
                  {['asked', 'snoozed', 'info'].includes(p.status) && <Btn className="small" onClick={() => decide(p, 'snooze', { minutes: 120 })}><Clock size={14} />Snooze 2 h</Btn>}
                  {['asked', 'snoozed', 'info', 'blocked'].includes(p.status) && <Btn className="danger small" onClick={() => decide(p, 'reject')}><X size={14} />Reject</Btn>}
                </div>
              </div>
              <div className="run-task">
                <strong>{p.title}</strong>
                {p.memoryHint && <div className="muted small mt-1">{p.memoryHint}</div>}
                {p.diagnosis && <div className="muted small mt-1">Suggested cause: {p.diagnosis}</div>}
                {p.command ? <div className="small mt-1">Fix: <code>{p.command}</code> → check that {p.expect}</div> : <div className="small muted mt-1">No safe automatic fix: needs a human.</div>}
              </div>
            </div>
          ))}</div> : <Empty icon={<ShieldCheck size={26} />}>No proposals awaiting review.</Empty>}
        </Body>}
        {qTab === 'ideas' && <Body>
          {backlogIdeas.length ? <div className="runs">{backlogIdeas.map((i: any) => (
            <div key={i.id} className="run">
              <div className="run-head">
                <div className="run-meta">
                  <strong className="mono">{i.id}</strong>
                  <Pill tone="info" dot={false}>{i.category}</Pill>
                  {i.project && <Pill tone="" dot={false}>{i.project}</Pill>}
                  <span>{ago(i.createdAt)}</span>
                </div>
                <div className="btn-row">
                  <Btn className="primary small" onClick={() => decideIdea(i, 'pick')}><Check size={14} />Propose</Btn>
                  <Btn className="danger small" onClick={() => decideIdea(i, 'dismiss')}><X size={14} />Dismiss</Btn>
                </div>
              </div>
              <div className="run-task">
                <strong>{i.title}</strong>
                {i.rationale && <div className="muted small mt-1">{i.rationale}</div>}
              </div>
            </div>
          ))}</div> : <Empty icon={<Lightbulb size={26} />}>No backlog ideas yet. Click &ldquo;Run review&rdquo; or send <code>ideas review</code> on WhatsApp.</Empty>}
        </Body>}
        {qTab === 'history' && <Body flush>
          {pastP.length > 0 && <><div className="ap-sub">Past proposals</div>
            <table>
              <thead><tr><th>Id</th><th>Problem</th><th>Outcome</th><th>When</th><th /></tr></thead>
              <tbody>{pastP.map((p: any) => (
                <tr key={p.id}>
                  <td className="mono">{p.id}</td>
                  <td className="task"><div className="clamp">{p.title}</div>{p.command && <div className="muted small mono">{p.command}</div>}</td>
                  <td><Pill tone={P_TONE[p.status]}>{p.status}</Pill>{p.rejectReason && <div className="muted small">“{p.rejectReason}”</div>}</td>
                  <td className="small">{ago(p.updatedAt)}</td>
                  <td><div className="btn-row">
                    <button className="btn ghost small" onClick={() => modal(`${p.id} · ${p.title}`, <ProposalDetails p={p} />)}>Details</button>
                    {p.status === 'failed' && <Btn className="small" onClick={() => decide(p, 'retry')}><RotateCcw size={14} />Retry</Btn>}
                  </div></td>
                </tr>
              ))}</tbody>
            </table></>}
          {pastIdeas.length > 0 && <><div className="ap-sub">Past ideas</div>
            <table>
              <thead><tr><th>Id</th><th>Idea</th><th>Status</th><th>When</th></tr></thead>
              <tbody>{pastIdeas.map((i: any) => (
                <tr key={i.id}>
                  <td className="mono">{i.id}</td>
                  <td className="task"><div className="clamp">{i.title}</div>{i.proposalId && <div className="muted small mono">Proposal {i.proposalId}</div>}</td>
                  <td><Pill tone={i.status === 'done' ? 'ok' : i.status === 'proposed' ? 'info' : ''}>{i.status}</Pill>{i.dismissReason && <div className="muted small">“{i.dismissReason}”</div>}</td>
                  <td className="small muted">{ago(i.updatedAt)}</td>
                </tr>
              ))}</tbody>
            </table></>}
          {!pastP.length && !pastIdeas.length && <Empty>No history yet.</Empty>}
        </Body>}
      </Panel>

      <Panel className="ap-findings" title={<h2 className="qtitle"><Radar size={17} /> Findings</h2>}
        right={<Tabs value={fTab} onChange={setFTab} tabs={[['open', 'Open', snap.open.length], ['resolved', 'Resolved', snap.resolved.length]]} />}>
        {fTab === 'open' ? <Body>
              {snap.open.length ? <div className="runs">{snap.open.map((f: any) => {
                const muted = f.mutedUntil > Date.now();
                return (
                  <div key={f.key} className={cx('run', f.severity === 'crit' ? 'finding-crit' : 'finding-warn')}>
                    <div className="run-head">
                      <div className="run-meta">
                        <Pill tone={TONE[f.severity]}>{SEV_LABEL[f.severity]}</Pill>
                        <span>{CHECK_LABEL[f.check] || f.check}</span>·<span>since {ago(f.firstSeen)}</span>·<span>seen {f.count}×</span>
                        {muted && <Pill tone="" dot={false}>muted until {fmtTime(f.mutedUntil)}</Pill>}
                      </div>
                      <div className="btn-row">
                        {muted
                          ? <Btn className="ghost small" onClick={() => mute(f.key, 0)}><Bell size={14} />Unmute</Btn>
                          : <><Btn className="ghost small" onClick={() => mute(f.key, 60)}><BellOff size={14} />Mute 1 h</Btn><Btn className="ghost small" onClick={() => mute(f.key, 1440)}>Mute 24 h</Btn></>}
                      </div>
                    </div>
                    <div className="run-task"><strong>{f.title}</strong>{f.detail && <div className="muted small mono mt-1">{f.detail}</div>}</div>
                  </div>
                );
              })}</div> : <Empty icon={<ShieldCheck size={26} />}>No open findings.</Empty>}
        </Body> : <Body flush>
              {snap.resolved.length ? (
                <table>
                  <thead><tr><th>Finding</th><th>Lasted</th><th>Resolved</th></tr></thead>
                  <tbody>{snap.resolved.map((f: any) => (
                    <tr key={f.key + f.resolvedAt}>
                      <td><Pill tone={TONE[f.severity]} className="mr-2">{SEV_LABEL[f.severity]}</Pill>{f.title}</td>
                      <td className="small">{Math.max(1, Math.round((f.resolvedAt - f.firstSeen) / 60000))} min</td>
                      <td className="small">{ago(f.resolvedAt)}</td>
                    </tr>
                  ))}</tbody>
                </table>
              ) : <Empty>Nothing resolved yet.</Empty>}
        </Body>}
      </Panel>

      <Panel className="ap-sensors" title={<h2 className="qtitle"><Activity size={17} /> Sensors</h2>} right={<Btn className="small" onClick={async () => { const s = await act(() => api('/api/autopilot/run', { method: 'POST', body: {} }), 'All checks ran'); if (s) setSnap(s); }}><Play size={14} />Run all now</Btn>}>
        <Body flush>
              {checks.length ? (
                <table>
                  <thead><tr><th>Check</th><th>Status</th><th>Last</th></tr></thead>
                  <tbody>{checks.map(([name, c]) => (
                    <tr key={name}>
                      <td><strong>{CHECK_LABEL[name] || name}</strong><div className="muted small">{c.summary}</div></td>
                      <td><Pill tone={c.ok ? 'ok' : TONE[c.severity] || 'warn'}>{c.ok ? 'OK' : `${c.problems} issue${c.problems === 1 ? '' : 's'}`}</Pill></td>
                      <td className="small muted">{ago(c.at)}<div>{c.ms} ms</div></td>
                    </tr>
                  ))}</tbody>
                </table>
              ) : <Empty>No sensor results yet. Use “Run all now” to check.</Empty>}
        </Body>
      </Panel>

      <Panel className="ap-more" title={<Tabs value={mTab} onChange={setMTab} tabs={[['activity', 'Activity', snap.events.length], ['policy', 'Policy', null], ['memory', 'Memory', lessons.length]]} />}
        right={<span className="muted small">{mTab === 'policy' ? 'set in the config' : 'newest first'}</span>}>
        <Body flush>
          {mTab === 'activity' && <>
              {snap.events.length ? (
                <table><tbody>{snap.events.map((e: any, i: number) => (
                  <tr key={i}>
                    <td className="small muted" style={{ whiteSpace: 'nowrap' }}>{fmtTime(e.at)}</td>
                    <td><Pill tone={e.type === 'resolved' ? 'ok' : e.type === 'opened' || e.type === 'escalated' ? TONE[e.severity] : ''} dot={false}>{e.type}</Pill></td>
                    <td className="small">{e.title}</td>
                  </tr>
                ))}</tbody></table>
              ) : <Empty>No events yet.</Empty>}
          </>}
          {mTab === 'policy' && <>
              <table><tbody>{Object.entries({ restart_user_service: 'ask', restart_system_unit: 'ask', restart_container: 'ask', cert_renew: 'ask', backup_rerun: 'ask', ...ap.policy }).map(([k, v]: any) => {
                return (
                  <tr key={k}>
                    <td>
                      {CLASS_LABEL[k] || k}
                      <div className="muted small mono">{k}</div>
                    </td>
                    <td>
                      <div className="btn-row" style={{ justifyContent: 'flex-end' }}>
                        <Pill tone={v === 'never' ? 'bad' : v === 'auto' ? 'info' : 'warn'} dot={false}>{v === 'ask' ? 'ask owner' : v}</Pill>
                      </div>
                    </td>
                  </tr>
                );
              })}</tbody></table>
          </>}
          {mTab === 'memory' && <>
              {lessons.length ? (
                <table>
                  <thead><tr><th>Finding</th><th>Outcome</th><th>Note</th><th>When</th></tr></thead>
                  <tbody>{lessons.map((l: any, i: number) => (
                    <tr key={l.at + '-' + i}>
                      <td className="task"><div className="mono small">{l.finding}</div>{l.command && <div className="muted small mono">{l.command}</div>}</td>
                      <td><Pill tone={L_TONE[l.outcome] || ''}>{l.outcome}</Pill></td>
                      <td className="small">{l.note || '–'}</td>
                      <td className="small muted">{ago(l.at)}</td>
                    </tr>
                  ))}</tbody>
                </table>
              ) : <Empty>No lessons recorded yet.</Empty>}
          </>}
        </Body>
      </Panel>
      </div>
    </AutopilotPage>
  );
}

export default function Autopilot() {
  const selected = () => {
    if (location.hash === '#backup') return 'backup';
    const key = location.hash.split('/')[1];
    return pages.some(([id]) => id === key) ? key : location.hash.startsWith('#autopilot') ? 'health' : 'scheduled';
  };
  const [view, setView] = useState(selected);
  useEffect(() => {
    const sync = () => setView(selected());
    sync();
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);
  const switcher = (
    <div className="seg pilot-nav" role="navigation" aria-label="Existing automations">
      {pages.map(([key, label, Icon]) =>
        <a key={key} href={'#studio/' + key} aria-current={view === key ? 'page' : undefined}>
          <Icon size={16} aria-hidden />{label}

        </a>)}
    </div>
  );
  return <>{switcher}<OperationsContent view={view}/></>;
}
