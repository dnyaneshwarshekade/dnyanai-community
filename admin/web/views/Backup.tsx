'use client';
import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, CircleDashed, CloudUpload, Loader2, MinusCircle, ShieldCheck, XCircle } from 'lucide-react';
import { api } from '@/lib/api';
import { ago, bytes, cx, elapsed, fmtTime } from '@/lib/format';
import { useAdmin } from '@/components/admin';
import { Body, Btn, Empty, Panel, Pill, usePoll, useUi } from '@/components/ui';

import { AutopilotPage, Metrics } from './AutopilotLayout';

const STEP: Record<string, string> = {
  pending: 'Waiting', collecting: 'Collecting', encrypting: 'Encrypting', uploading: 'Uploading',
  downloading: 'Downloading', verifying: 'Checking', done: 'Done', failed: 'Failed', skipped: 'Skipped',
};
const tone = (s?: string) => (s === 'success' || s === 'done' || s === 'ok' ? 'ok' : s === 'failed' || s === 'bad' ? 'bad' : s === 'warn' || s === 'skipped' ? 'warn' : 'info');
const duration = (a?: string, b?: string) => {
  if (!a || !b) return '–';
  const s = Math.round((Date.parse(b) - Date.parse(a)) / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};
const left = (s?: number | null) => (s == null ? '' : s < 60 ? ` · ${Math.round(s)}s left` : ` · ${Math.round(s / 60)}m left`);

function Icon({ state }: { state: string }) {
  if (state === 'done') return <CheckCircle2 size={16} className="bk-ok" aria-hidden />;
  if (state === 'failed') return <XCircle size={16} className="bk-bad" aria-hidden />;
  if (state === 'skipped') return <MinusCircle size={16} className="bk-warn" aria-hidden />;
  if (state === 'pending') return <CircleDashed size={16} className="muted" aria-hidden />;
  return <Loader2 size={16} className="bk-spin" aria-hidden />;
}

const Bar = ({ value, state, label, big }: { value: number; state?: string; label: string; big?: boolean }) => (
  <div className={cx('bk-bar', big && 'big', tone(state))} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value}>
    <i style={{ width: `${value}%` }} />
  </div>
);

export default function Backup() {
  const { auto } = useAdmin();
  const { confirm, act } = useUi();
  const [view, setView] = useState<"Coverage"|"History">("Coverage");
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try { setData(await api('/api/backup')); setError(''); } catch (e: any) { setError(e.message); }
  }, []);
  useEffect(() => { load(); }, [load]);
  const running = data?.status?.state === 'running';
  usePoll(load, running ? 1500 : 15000, auto || running);

  if (!data) return <Empty>{error || 'Loading backup status…'}</Empty>;
  const { status, history, timer, lastGood, passphraseSet } = data;
  const verify = status?.mode === 'verify';

  const start = async (mode: 'run' | 'verify') => {
    const ok = await confirm(mode === 'run' ? 'Back up now?' : 'Verify the latest backup?',
      mode === 'run' ? 'Encrypts this server’s data and uploads it to Google Drive. A full upload can take several hours. Services stay online.'
        : 'Downloads the newest backup, checks every checksum and decrypts it. The automation restore test runs in temporary containers. Live data stays untouched.',
      mode === 'run' ? 'Back up' : 'Verify');
    if (!ok) return;
    await act(() => api('/api/backup/run', { method: 'POST', body: { mode } }), mode === 'run' ? 'Backup started' : 'Verification started');
    setTimeout(load, 800);
  };

  const checked = lastGood && history.find((h:any) => h.mode==='verify' && h.id===lastGood.id)?.state==='success';
  const protectedAutomation = lastGood?.archiveIds?.includes('automation') && lastGood.drill;
  const parts = status?.parts ?? [];
  const complete = parts.filter((p:any)=>p.state==='done').length;
  const current = parts.find((p:any)=>!['pending','done','skipped','failed'].includes(p.state));
  const alerts = [
    error, status?.error, ...new Set<string>(status?.warnings ?? []),
    !passphraseSet && 'Backup passphrase missing.',
    !timer.active && 'Nightly schedule is off or unavailable.',
    !lastGood ? 'No successful upload recorded.' : !protectedAutomation && 'The last upload predates n8n and CI recovery checks. Run a full backup.',
    lastGood && Date.now()-Date.parse(lastGood.finishedAt)>36*3600000 && 'Last successful upload is over 36 hours old.',
  ].filter(Boolean);
  return <AutopilotPage title="Backup & recovery" reload={load}
    actions={<>
      <Btn className="small primary" disabled={running || !passphraseSet} onClick={()=>start('run')}><CloudUpload size={15}/>Back up now</Btn>
      <Btn className="small" disabled={running || !lastGood || !passphraseSet} onClick={()=>start('verify')}><ShieldCheck size={15}/>Verify latest</Btn>
    </>}
    switcher={<div className="seg pg-tabs" role="group" aria-label="Backup details">
      {(['Coverage','History'] as const).map(name=><button key={name} aria-pressed={view===name} className={view===name?'on':''} onClick={()=>setView(name)}>{name}</button>)}
    </div>}
    status={<Pill tone={running?'info':alerts.length?'warn':checked?'ok':'info'}>{running?(verify?'Verifying':'Backing up'):alerts.length?'Needs attention':checked?'Archives verified':'Verification pending'}</Pill>}
    description={<>Google Drive · {timer.next?'Next run '+fmtTime(timer.next):'No scheduled run'} · {status?.drive?.free!=null?bytes(status.drive.free)+' free':'Quota unavailable'}</>}>
    <Metrics items={[
      {name:'Last upload',value:lastGood?ago(lastGood.finishedAt):'Never',tone:lastGood?'ok':'bad'},
      {name:'Encrypted size',value:lastGood?bytes(lastGood.bytes):'–'},
      {name:'Recovery test',value:protectedAutomation?'Passed':'Pending',tone:protectedAutomation?'ok':'warn'},
      {name:'Drive verification',value:checked?'Passed':'Pending',tone:checked?'ok':'warn'},
    ]}/>
    {alerts.length>0 && <div className="pilot-notice" role="alert">{alerts.map((a,i)=><div key={i}>{a}</div>)}</div>}
    {view==='Coverage' ? <>
      <Panel title={verify?'Archive verification':'Backup coverage'} right={<span className="muted small" aria-live="polite">{complete} of {parts.length} complete</span>}>
        {status && <div className="pilot-toolbar">
          <Pill tone={tone(status.state)}>{status.state}</Pill>
          <span className="small">{fmtTime(status.startedAt)} · {running?elapsed(status.startedAt):duration(status.startedAt,status.finishedAt)}</span>
          {running && <><span className="muted small">{current?.label} · {status.percent}%</span><Bar big value={status.percent} state={status.state} label="Overall progress"/></>}
        </div>}
        <Body flush>
          {!parts.length ? <Empty>No archives recorded yet.</Empty> : <ul className="bk-parts">
            {parts.map((p:any)=><li key={p.id}>
              <Icon state={p.state}/>
              <div className="bk-part">
                <strong>{p.label}</strong>
                {p.note && <div className="muted small">{p.note}</div>}
                {running && !['pending','done','skipped','failed'].includes(p.state) && <>
                  <Bar value={p.percent} state={p.state} label={p.label}/>
                  <div className="muted small">{p.percent}% {p.speed? ' · '+bytes(p.speed)+'/s'+left(p.eta):''}</div>
                </>}
              </div>
              <span className="muted small">{p.bytes?bytes(p.bytes):'–'}</span>
              <Pill tone={tone(p.state)}>{STEP[p.state]||p.state}</Pill>
            </li>)}
          </ul>}
        </Body>
      </Panel>
      <Panel title="Recovery checks">
        <Body className="bk-explain">
          <div><strong>Automation restore</strong><div className="muted small">Tests the encrypted n8n database, published webhook, credential and CI checkout in isolation before upload.</div></div>
          <div><strong>Drive verification</strong><div className="muted small">Verify latest downloads the full set, checks hashes and archive readability, and repeats the automation restore. It does not start a replacement server.</div></div>
        </Body>
      </Panel>
    </> : <Panel title="Run history" right={<span className="muted small">{history.length} recent runs</span>}>
      <Body flush className="table-wrap">
        {history.length ? <table className="rt">
          <thead><tr><th>Started</th><th>Action</th><th>Archives</th><th>Size</th><th>Duration</th><th>Result</th></tr></thead>
          <tbody>{history.map((h:any,i:number)=><tr key={i}>
            <td>{fmtTime(h.startedAt)}</td><td>{h.mode==='verify'?'Verify':'Backup'}</td><td>{h.parts}</td>
            <td>{h.bytes?bytes(h.bytes):'–'}</td><td>{duration(h.startedAt,h.finishedAt)}</td>
            <td><Pill tone={tone(h.state)}>{h.state}</Pill>{h.error && <div className="small">{h.error}</div>}</td>
          </tr>)}</tbody>
        </table> : <Empty>No runs yet.</Empty>}
      </Body>
    </Panel>}
  </AutopilotPage>;
}
