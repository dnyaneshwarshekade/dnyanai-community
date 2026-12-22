'use client';
import HistoryView from './History';
import { Segmented } from '@/components/Segmented';
import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { api } from '@/lib/api';
import { ago, bytes, cx, fmtTime } from '@/lib/format';
import { useAdmin } from '@/components/admin';
import { Body, Btn, Empty, LogView, Panel, Pill, usePoll, useUi } from '@/components/ui';

const serviceName = (unit: string) => {
  if (unit === 'dnyanai-bridge' || unit === 'wa-t3-bridge') return 'DnyanAI Bridge';
  if (['dnyanadmin', 'dnyanai-backend', 'wa-admin'].includes(unit)) return 'DnyanAdmin';
  return unit;
};

function selectedPage() {
  return ['#history', '#services/history'].includes(location.hash) ? 'history' : 'logs';
}

export default function Services() {
  const [page, setPage] = useState(selectedPage);
  useEffect(() => {
    const sync = () => setPage(selectedPage());
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);
  return <div className="service-pages">
    <Segmented label="Services & logs" value={page}
      options={[['logs', 'Services & logs'], ['history', 'History']]}
      onChange={next => { location.hash = next === 'history' ? 'services/history' : 'services'; }} />
    {page === 'history' ? <HistoryView /> : <ServiceLogs />}
  </div>;
}

function ServiceLogs() {
  const { state, loadState, auto } = useAdmin();
  const { confirm, act } = useUi();
  const [services, setServices] = useState<any[] | null>(null);
  const [unit, setUnit] = useState('');
  const [lines, setLines] = useState(200);
  const [filter, setFilter] = useState('');
  const [raw, setRaw] = useState<string[]>([]);
  const [audit, setAudit] = useState<any[] | null>(null);
  const [aq, setAq] = useState('');

  const loadSvc = useCallback(async () => {
    const r = await api('/api/services');
    setServices(r.services);
    setUnit(current => r.services.find((s: any) => serviceName(s.unit) === serviceName(current || 'dnyanai-bridge'))?.unit ?? current);
  }, []);
  const loadLog = useCallback(async () => { if (!unit) return; const r = await api(`/api/logs?unit=${unit}&lines=${lines}`); setRaw(r.lines); }, [unit, lines]);
  useEffect(() => { loadSvc().catch(() => {}); api('/api/audit').then(r => setAudit(r.entries)).catch(() => setAudit([])); }, [loadSvc]);
  useEffect(() => { loadLog().catch(() => {}); }, [loadLog]);
  usePoll(async () => { await loadSvc(); await loadLog(); await loadState(); }, 5000, auto);

  const shown = filter ? raw.filter(l => l.toLowerCase().includes(filter.toLowerCase())) : raw;

  const auditShown = (audit || []).filter(e => !aq || JSON.stringify(e).toLowerCase().includes(aq.toLowerCase()));
  const down = (services || []).filter(s => s.active !== 'active' && s.active !== 'inactive').length;

  return (
    <div className="pg sv-fit">
      <div className="sv-tiles" role="group" aria-label="Services">
        {services ? services.map(s => {
          const tone = s.active === 'active' ? 'ok' : s.active === 'inactive' ? '' : 'bad';
          return (
            <div key={s.unit} className={cx('stat sv-tile', tone, unit === s.unit && 'on')}>
              <div className="run-head pl-2"><strong className="clamp-1" title={serviceName(s.unit)}>{serviceName(s.unit)}</strong><Pill tone={tone}>{s.active === 'active' ? s.sub : s.active}</Pill></div>
              <div className="sub clamp-1" title={s.description || ''}>{s.description || ''}</div>
              <div className="sub clamp-1">{s.active === 'active' ? `up ${ago(s.since).replace(' ago', '')} · ${bytes(s.memory)} · ${s.restarts} restarts` : `enabled: ${s.enabled || '?'}`}</div>
              <div className="btn-row pl-2 sv-tile-btns">
                <button className={cx('btn small', unit === s.unit && 'on')} aria-pressed={unit === s.unit} onClick={() => setUnit(s.unit)}>{unit === s.unit ? 'Showing logs' : 'Logs'}</button>
                <Btn className="small danger" onClick={async () => {
                  const busy = serviceName(s.unit) === 'DnyanAI Bridge' && state?.bridge?.pending?.length;
                  const verb = s.active === 'active' ? 'Restart' : 'Start';
                  if (!(await confirm(`${verb} ${serviceName(s.unit)}?`, (busy ? `${busy} T3 run(s) in progress will pause and resume after the restart. ` : '') + (serviceName(s.unit) === 'DnyanAdmin' ? 'This dashboard reloads in a few seconds.' : 'Takes a few seconds.'), verb, true))) return;
                  const r: any = await act(() => api('/api/services/restart', { method: 'POST', body: { unit: s.unit } }), `${serviceName(s.unit)} restarted`);
                  if (r?.selfRestart) setTimeout(() => location.reload(), 3000); else loadSvc().catch(() => {});
                }}>{s.active === 'active' ? 'Restart' : 'Start'}</Btn>
              </div>
            </div>
          );
        }) : <Empty>Loading services…</Empty>}
      </div>
      <Panel className="sv-logs" title={<h2 className="qtitle">Logs <span className="muted small sv-unit">{serviceName(unit)}{down ? ` · ${down} service(s) down` : ''}</span></h2>} right={
        <div className="toolbar sv-log-tools">
          <select value={unit} onChange={e => setUnit(e.target.value)} aria-label="Service">{services?.map(({unit: u}) => <option key={u} value={u}>{serviceName(u)}</option>)}</select>
          <select value={lines} onChange={e => setLines(Number(e.target.value))} aria-label="Lines">{[100, 200, 500, 1000].map(n => <option key={n} value={n}>{n} lines</option>)}</select>
          <input type="search" placeholder="Filter lines…" value={filter} onChange={e => setFilter(e.target.value)} />
          <Btn className="small" onClick={() => loadLog()}><RefreshCw size={14} />Refresh</Btn>
        </div>
      }>
        <Body className="sv-logbody">
          <LogView lines={shown} />
          {filter && <div className="muted small sv-count">{shown.length} of {raw.length} lines match</div>}
        </Body>
      </Panel>
      <Panel className="sv-audit" title="Admin audit log" right={<span className="muted small pg-note">{audit ? `${auditShown.length} of ${audit.length}` : ''} · every change made here</span>}>
        <Body className="bar"><div className="toolbar"><input type="search" placeholder="Search action, user, details…" value={aq} onChange={e => setAq(e.target.value)} /></div></Body>
        <Body flush className="table-wrap cap">
          {!audit ? <Empty>Loading…</Empty> : auditShown.length ? (
            <table className="rt">
              <thead><tr><th>When</th><th>Action</th><th>Details</th></tr></thead>
              <tbody>{auditShown.map((e, i) => {
                const { at, action, ip, ...rest } = e;
                const details = JSON.stringify(rest);
                return (
                  <tr key={i}>
                    <td className="small nowrap rt-inline" title={fmtTime(at)}>{ago(at)}<div className="muted">{fmtTime(at)}</div></td>
                    <td className="rt-inline"><code>{action}</code></td>
                    <td className="small mono sv-details"><div className="clamp" title={details}>{details}</div></td>
                  </tr>
                );
              })}</tbody>
            </table>
          ) : <Empty>{audit.length ? 'No matching entries.' : 'No admin actions yet.'}</Empty>}
        </Body>
      </Panel>
    </div>
  );
}
