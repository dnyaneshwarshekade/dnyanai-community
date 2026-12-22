'use client';
import { useCallback, useEffect, useState } from 'react';
import { Cpu, HardDrive, MemoryStick, Network, Server } from 'lucide-react';
import { api } from '@/lib/api';
import { bytes, cx } from '@/lib/format';
import { useAdmin } from '@/components/admin';
import { Body, Panel, usePoll } from '@/components/ui';


const tone = (v: number | null | undefined, warn: number, crit: number) => v == null ? '' : v >= crit ? 'bad' : v >= warn ? 'warn' : 'ok';
const rate = (n: number | null | undefined) => n == null ? '–' : bytes(n) + '/s';
const dur = (s: number) => { const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600); return d ? `${d}d ${h}h` : `${h}h ${Math.floor((s % 3600) / 60)}m`; };

/** Responsive area chart for one metric over the last hour. */
function Trend({ data, max, label }: { data: number[]; max?: number; label: string }) {
  if (data.length < 2) return <div className="sm-trend empty" />;
  const W = 100, H = 30, top = max ?? Math.max(1, ...data);
  const pts = data.map((v, i) => `${((i / (data.length - 1)) * W).toFixed(2)},${(H - (Math.min(v, top) / top) * (H - 2) - 1).toFixed(2)}`);
  return (
    <svg className="sm-trend" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`${label}, last hour`}>
      <path className="sm-area" d={`M0,${H} L${pts.join(' L')} L${W},${H} Z`} />
      <path className="sm-line" d={`M${pts.join(' L')}`} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function Meter({ icon, label, value, t, sub, data, max }: { icon: React.ReactNode; label: string; value: string; t: string; sub: React.ReactNode; data: number[]; max?: number }) {
  return (
    <div className={cx('sm-meter', t)}>
      <div className="sm-head"><span className="sm-label">{icon}{label}</span><span className="sm-value">{value}</span></div>
      <div className="sm-row">

        <Trend data={data} max={max} label={label} />
      </div>
      <div className="sm-sub">{sub}</div>
    </div>
  );
}

export default function ServerMonitor({ className }: { className?: string }) {
  const { auto } = useAdmin();
  const [d, setD] = useState<any>(null);
  const [hosts, setHosts] = useState<any[]>([]);
  const [err, setErr] = useState('');
  const load = useCallback(async () => { try { setD(await api('/api/sysmon')); setErr(''); } catch (e: any) { setErr(e.message); } }, []);
  const loadHosts = useCallback(async () => { try { const r = await api('/api/sysmon/hosts'); setHosts(r?.hosts || []); } catch {} }, []);
  useEffect(() => { load(); loadHosts(); }, [load, loadHosts]);
  usePoll(load, 10_000, auto);
  usePoll(loadHosts, 30_000, auto);

  const h: any[] = d?.history || [];
  const n = d?.now;
  const m = d?.mem;
  const root = d?.disks?.[0];
  const w = d?.warn || { disk: 85, diskCrit: 95, mem: 90 };
  const memPct = m ? Math.round((1000 * m.used) / m.total) / 10 : null;
  const cpuT = tone(n?.cpu, 70, 90), memT = tone(memPct, w.mem - 10, w.mem), diskT = tone(root?.pct, w.disk, w.diskCrit);
  const worst = [cpuT, memT, diskT].includes('bad') ? 'bad' : [cpuT, memT, diskT].includes('warn') ? 'warn' : 'ok';
  const netData = h.map(x => (x.rxps || 0) + (x.txps || 0));

  return (
    <Panel className={cx('sm-panel', className)}
      title={<h2 className="qtitle"><Server size={16} /> Server · {d?.host || '…'} <span className={cx('sm-led', d && worst)} /></h2>}
      right={<span className="muted small">{d ? `${d.cpus} vCPU · up ${dur(d.uptime)} · every 10 s` : err ? <span className="error">{err}</span> : 'loading…'}</span>}>
      <Body className="sm-body">
        <div className="sm-grid">
          <Meter icon={<Cpu size={13} />} label="CPU" value={Number.isFinite(n?.cpu) ? `${n.cpu.toFixed(0)}%` : '–'} t={cpuT} max={100}
            data={h.map(x => x.cpu).filter(Number.isFinite)} sub={d ? <>load {d.load.map((x: number) => x.toFixed(2)).join(' · ')}{n?.iowait ? ` · io ${n.iowait}%` : ''}</> : '–'} />
          <Meter icon={<MemoryStick size={13} />} label="RAM" value={memPct != null ? `${memPct.toFixed(0)}%` : '–'} t={memT} max={100}
            data={h.map(x => x.mem)} sub={m ? <>{bytes(m.used)} / {bytes(m.total)}{m.swapTotal ? ` · swap ${bytes(m.swapUsed)}` : ''}</> : '–'} />
          <Meter icon={<HardDrive size={13} />} label="Disk /" value={root ? `${root.pct.toFixed(0)}%` : '–'} t={diskT} max={100}
            data={h.map(x => x.disk).filter((x: any) => x != null)} sub={root ? <>{bytes(root.free)} free of {bytes(root.total)}</> : '–'} />
          <Meter icon={<Network size={13} />} label="Network" value={n ? rate((n.rxps || 0) + (n.txps || 0)) : '–'} t=""
            data={netData} sub={n ? <>↓ {rate(n.rxps)} · ↑ {rate(n.txps)}</> : '–'} />
        </div>
        {d?.top?.length > 0 && (
          <div className="sm-top"><span className="sm-top-l">Top memory</span>
            {d.top.slice(0, 5).map((p: any) => <span key={p.pid} className="sm-proc" title={`pid ${p.pid} · ${p.mem}% RAM · ${p.cpu}% CPU avg`}>{p.name} <b>{bytes(p.rss)}</b></span>)}
          </div>
        )}
        {d?.disks?.length > 1 && (
          <div className="sm-top"><span className="sm-top-l">Other disks</span>
            {d.disks.slice(1).map((x: any) => <span key={x.path} className={cx('sm-proc', tone(x.pct, w.disk, w.diskCrit))}>{x.path} <b>{x.pct.toFixed(0)}%</b></span>)}
          </div>
        )}
        {hosts.length > 0 && (
          <div className="sm-hosts">
            {hosts.map((h: any) => {
              const mp = h.ok && h.mem?.total ? (100 * h.mem.used) / h.mem.total : null;
              const ht = !h.ok ? 'bad' : [tone(h.cpu, 70, 90), tone(mp, w.mem - 10, w.mem), tone(h.disk?.pct, w.disk, w.diskCrit)].includes('bad') ? 'bad'
                : [tone(h.cpu, 70, 90), tone(mp, w.mem - 10, w.mem), tone(h.disk?.pct, w.disk, w.diskCrit)].includes('warn') ? 'warn' : 'ok';
              return (
                <div key={h.name} className={cx('sm-host', ht)}>
                  <div className="sm-host-head">
                    <strong>{h.name}</strong>
                    <span className={cx('sm-led', ht)} />
                    {h.ok ? <span className="muted small">up {dur(h.uptime)}</span> : <span className="badc small">{h.error || 'unreachable'}</span>}
                  </div>
                  {h.ok && (
                    <div className="sm-host-vals">
                      <span>CPU <b>{h.cpu != null ? `${h.cpu.toFixed(0)}%` : '–'}</b></span>
                      <span>RAM <b>{mp != null ? `${mp.toFixed(0)}%` : '–'}</b></span>
                      <span>Disk <b>{h.disk?.pct != null ? `${h.disk.pct.toFixed(0)}%` : '–'}</b></span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Body>
    </Panel>
  );
}
