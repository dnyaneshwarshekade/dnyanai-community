'use client';
// "Quantum" connection map: the host core in the middle, agents on the inner orbit, everything they touch
// (AWS accounts, servers, MCP servers, repos, web hosts, WhatsApp, you) on the outer orbit.
// Live links carry moving photons; targets shared by several agents are drawn "entangled".
// Pure SVG + CSS (no chart library); motion is off under prefers-reduced-motion.
import { useMemo, useState } from 'react';
import { cx } from '@/lib/format';
import Avatar3D from './Avatar3D';

export const KIND_LABEL: Record<string, string> = {
  aws: 'AWS accounts', server: 'Servers', mcp: 'MCP & tools', web: 'Web', files: 'Files & repos', git: 'GitHub',
  shell: 'Local shell', docker: 'Containers', db: 'Databases', whatsapp: 'WhatsApp', human: 'You', agent: 'Sub-agents',
  t3: 'T3 Code', skill: 'Skills', service: 'Services',
};
export const STATUS_LABEL: Record<string, string> = {
  working: 'Working', thinking: 'Thinking', asking: 'Asking you', done: 'Done', failed: 'Failed', stopped: 'Stopped', idle: 'Idle',
};
export const isLive = (s: string) => s === 'working' || s === 'thinking' || s === 'asking';

type Agent = { threadId: string; title: string; project: string; status: string; parentThreadId?: string | null; alert?: string | null };
type Target = { id: string; kind: string; label: string; count: number; agents: string[]; lastAt: string; active: boolean; risk?: boolean };
type Link = { agent: string; target: string; count: number; lastAt: string; active: boolean; ops: Record<string, number> };

const W = 1200, H = 660, CX = 600, CY = 330;
const RA = { x: 190, y: 118 };   // agent orbit
const RT = { x: 405, y: 252 };   // target orbit
const TAU = Math.PI * 2;

function initials(a: Agent) {
  const w = (a.title || a.project || '?').replace(/^(WA|QA)( retry)?:\s*/i, '').split(/[\s\-_/]+/).filter(Boolean);
  return ((w[0]?.[0] || '?') + (w[1]?.[0] || '')).toUpperCase();
}
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** Spread desired angles so neighbours keep a minimum gap, without moving the group off-centre. */
function spread(desired: number[], gap: number) {
  const n = desired.length;
  if (n < 2) return desired.slice();
  const idx = desired.map((d, i) => [d, i] as const).sort((a, b) => a[0] - b[0]);
  const f = idx.map(([d]) => d);
  for (let i = 1; i < n; i++) f[i] = Math.max(f[i], f[i - 1] + gap);
  const over = f[n - 1] - (f[0] + TAU - gap);
  if (over > 0) for (let i = 1; i < n; i++) f[i] -= (over * i) / (n - 1);
  const shift = f.reduce((s, v, i) => s + (v - idx[i][0]), 0) / n;
  const out = new Array(n);
  idx.forEach(([, orig], i) => { out[orig] = f[i] - shift; });
  return out;
}

// deterministic background "particles"
const STARS = (() => {
  let s = 7;
  const r = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  return Array.from({ length: 70 }, () => ({ x: r() * W, y: r() * H, r: 0.6 + r() * 1.2, o: 0.15 + r() * 0.35 }));
})();

const MAP_TARGETS = 30;

export default function QuantumMap({ agents, targets: allTargets, links, agentLinks, selected, focus, onSelect, onFocus, hostLabel = 'localhost' }: {
  agents: Agent[]; targets: Target[]; links: Link[]; agentLinks: { from: string; to: string }[];
  selected: string | null; focus: string | null;
  onSelect: (id: string | null) => void; onFocus: (id: string | null) => void; hostLabel?: string;
}) {
  const [hover, setHover] = useState<string | null>(null);
  const targets = useMemo(() => {
    const first=allTargets.slice(0,MAP_TARGETS);
    const pinned=allTargets.find(t=>t.id===focus);
    if(pinned && !first.includes(pinned)) first[first.length-1]=pinned;
    return first;
  }, [allTargets,focus]);
  const crowded = agents.length > 7;
  const nodeR = Math.max(13, Math.min(21, 880 / (Math.max(agents.length, 1) * 2.3)));

  const layout = useMemo(() => {
    const ordered = [...agents].sort((a, z) => Number(isLive(z.status)) - Number(isLive(a.status)));
    const n = ordered.length;
    const aPos = new Map<string, { x: number; y: number; ang: number }>();
    ordered.forEach((a, i) => {
      const ang = -Math.PI / 2 + (TAU * i) / Math.max(n, 1);
      const k = n > 10 ? (i % 2 ? 0.78 : 1.12) : 1;   // two staggered orbits when crowded
      aPos.set(a.threadId, n === 1 ? { x: CX, y: CY - RA.y, ang } : { x: CX + RA.x * k * Math.cos(ang), y: CY + RA.y * k * Math.sin(ang), ang });
    });
    // each target sits near the circular mean of the agents that use it
    const desired = targets.map((t, i) => {
      let sx = 0, sy = 0;
      for (const id of t.agents) { const p = aPos.get(id); if (p) { sx += Math.cos(p.ang); sy += Math.sin(p.ang); } }
      return Math.hypot(sx, sy) < 1e-6 ? -Math.PI / 2 + (TAU * i) / Math.max(targets.length, 1) : Math.atan2(sy, sx);
    });
    const gap = Math.min(TAU / Math.max(targets.length, 1), 0.42) * 0.96;
    const final = spread(desired, gap);
    const tPos = new Map<string, { x: number; y: number; ang: number }>();
    targets.forEach((t, i) => {
      const ang = final[i];
      tPos.set(t.id, { x: CX + RT.x * Math.cos(ang), y: CY + RT.y * Math.sin(ang), ang });
    });
    return { ordered, aPos, tPos };
  }, [agents, targets]);

  const tById = useMemo(() => new Map(targets.map(t => [t.id, t])), [targets]);
  const active = hover || (focus ? 't:' + focus : selected ? 'a:' + selected : null);
  const related = useMemo(() => {
    if (!active) return null;
    const s = new Set<string>([active]);
    for (const l of links) {
      if (active === 'a:' + l.agent) s.add('t:' + l.target);
      if (active === 't:' + l.target) s.add('a:' + l.agent);
    }
    for (const l of agentLinks) {
      if (active === 'a:' + l.from) s.add('a:' + l.to);
      if (active === 'a:' + l.to) s.add('a:' + l.from);
    }
    return s;
  }, [active, links, agentLinks]);
  const dim = (id: string) => related && !related.has(id);
  const linkDim = (l: Link) => related && !(related.has('a:' + l.agent) && related.has('t:' + l.target) && (active === 'a:' + l.agent || active === 't:' + l.target));

  const curve = (a: { x: number; y: number }, b: { x: number; y: number }, bend = 0.14) => {
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2, dx = b.x - a.x, dy = b.y - a.y;
    return `M${a.x.toFixed(1)},${a.y.toFixed(1)} Q${(mx - dy * bend).toFixed(1)},${(my + dx * bend).toFixed(1)} ${b.x.toFixed(1)},${b.y.toFixed(1)}`;
  };
  const maxCount = Math.max(1, ...links.map(l => l.count));
  const now = Date.now();
  const anyLive = agents.some(a => isLive(a.status));

  return (
    <div className="qmap-wrap">
      <svg className="qmap" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Connection map: ${agents.length} agents, ${targets.length} targets`}
        onClick={e => { if (e.target === e.currentTarget) { onSelect(null); onFocus(null); } }}>
        <defs>
          <radialGradient id="qm-core" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="rgb(var(--brand-accent))" stopOpacity=".9" />
            <stop offset="100%" stopColor="rgb(var(--brand))" stopOpacity="1" />
          </radialGradient>
          <radialGradient id="qm-glow" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="rgb(var(--brand))" stopOpacity=".22" />
            <stop offset="100%" stopColor="rgb(var(--brand))" stopOpacity="0" />
          </radialGradient>
        </defs>
        <g className="qm-stars" aria-hidden>{STARS.map((s, i) => <circle key={i} cx={s.x} cy={s.y} r={s.r} opacity={s.o} />)}</g>
        <circle cx={CX} cy={CY} r={150} fill="url(#qm-glow)" aria-hidden />
        <ellipse className="qm-orbit" cx={CX} cy={CY} rx={RA.x} ry={RA.y} aria-hidden />
        <ellipse className={cx('qm-orbit outer', anyLive && 'spin')} cx={CX} cy={CY} rx={RT.x} ry={RT.y} aria-hidden />

        {/* core → agent */}
        {layout.ordered.map(a => {
          const p = layout.aPos.get(a.threadId)!;
          return <path key={'c' + a.threadId} d={curve({ x: CX, y: CY }, p, 0.05)} className={cx('qm-core-link', isLive(a.status) && 'live', dim('a:' + a.threadId) && 'dim')} />;
        })}

        {/* agent → agent (delegation / sub-agent threads) */}
        {agentLinks.map(l => {
          const a = layout.aPos.get(l.from), b = layout.aPos.get(l.to);
          if (!a || !b) return null;
          return <path key={'aa' + l.from + l.to} d={curve(a, b, 0.35)} className={cx('qm-alink', dim('a:' + l.from) && dim('a:' + l.to) && 'dim')} />;
        })}

        {/* agent → target */}
        {links.map(l => {
          const a = layout.aPos.get(l.agent), t = layout.tPos.get(l.target), tg = tById.get(l.target);
          if (!a || !t || !tg) return null;
          const d = curve(a, t);
          const recent = Math.max(0.25, 1 - (now - Date.parse(l.lastAt)) / (6 * 3600_000));
          const w = 1 + 3.2 * Math.sqrt(l.count / maxCount);
          const entangled = tg.agents.length > 1;
          return (
            <g key={'l' + l.agent + l.target} className={cx('qm-link', 'k-' + tg.kind, l.active && 'live', entangled && 'entangled', linkDim(l) && 'dim')}>
              <path d={d} strokeWidth={w} style={{ opacity: l.active ? 1 : recent * 0.75 }}>
                <title>{`${tg.label} · ${l.count} call${l.count > 1 ? 's' : ''} · ${Object.entries(l.ops).map(([k, v]) => `${k} ${v}`).join(', ')}`}</title>
              </path>
              {l.active && <>
                <circle r={3.4} className="photon"><animateMotion dur="2.2s" repeatCount="indefinite" path={d} /></circle>
                <circle r={2.4} className="photon"><animateMotion dur="2.2s" begin="1.1s" repeatCount="indefinite" path={d} /></circle>
              </>}
            </g>
          );
        })}

        {/* core */}
        <g className="qm-core" transform={`translate(${CX},${CY})`}>
          <circle r={46} className="qm-core-halo" />
          <text className="qm-core-label" dy="62">{hostLabel}</text>
        </g>

        {/* targets */}
        {targets.map(t => {
          const p = layout.tPos.get(t.id)!;
          const r = 5 + Math.min(9, Math.log2(t.count + 1) * 1.8);
          const c = Math.cos(p.ang), s = Math.sin(p.ang);
          const anchor = Math.abs(c) < 0.22 ? 'middle' : c > 0 ? 'start' : 'end';
          const lx = p.x + c * (r + 8), ly = p.y + s * (r + 8) + (Math.abs(c) < 0.22 ? (s > 0 ? 10 : -4) : 4);
          const id = 't:' + t.id;
          return (
            <g key={t.id} className={cx('qm-target', 'k-' + t.kind, t.risk && 'risk', t.active && 'hot', t.agents.length > 1 && 'entangled', dim(id) && 'dim', focus === t.id && 'focus')}
              tabIndex={0} role="button" aria-label={`${t.label}: ${t.count} uses by ${t.agents.length} agent(s)`}
              onMouseEnter={() => setHover(id)} onMouseLeave={() => setHover(null)} onFocus={() => setHover(id)} onBlur={() => setHover(null)}
              onClick={() => onFocus(focus === t.id ? null : t.id)} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onFocus(focus === t.id ? null : t.id); } }}>
              <title>{`${t.label} (${KIND_LABEL[t.kind] || t.kind}) · ${t.count} uses · ${t.agents.length} agent(s)`}</title>
              {t.agents.length > 1 && <circle cx={p.x} cy={p.y} r={r + 6} className="qm-entangle" />}
              {t.active && <circle cx={p.x} cy={p.y} r={r + 4} className="qm-hot" />}
              {t.risk && <circle cx={p.x} cy={p.y} r={r + 9} className="qm-risk" />}
              <circle cx={p.x} cy={p.y} r={r} className="qm-tnode" />
              {t.risk && <path className="qm-shield" transform={`translate(${(p.x + r * 0.7).toFixed(1)},${(p.y - r * 0.7 - 12).toFixed(1)})`} d="M6 0 L12 2.4 V6.6 C12 10.2 9.4 12.6 6 14 C2.6 12.6 0 10.2 0 6.6 V2.4 Z" />}
              <text x={lx} y={ly} textAnchor={anchor} className="qm-tlabel">{clip(t.label, 26)}</text>
            </g>
          );
        })}

        {/* agents */}
        {layout.ordered.map(a => {
          const p = layout.aPos.get(a.threadId)!;
          const id = 'a:' + a.threadId;
          const below = p.y >= CY - 10;
          return (
            <g key={a.threadId} className={cx('qm-agent', 's-' + a.status, a.alert && 'alert-' + a.alert, isLive(a.status) && 'live', selected === a.threadId && 'sel', dim(id) && 'dim')}
              transform={`translate(${p.x.toFixed(1)},${p.y.toFixed(1)})`} tabIndex={0} role="button"
              aria-label={`Agent ${a.title}: ${STATUS_LABEL[a.status] || a.status}`}
              onMouseEnter={() => setHover(id)} onMouseLeave={() => setHover(null)} onFocus={() => setHover(id)} onBlur={() => setHover(null)}
              onClick={() => onSelect(selected === a.threadId ? null : a.threadId)}
              onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(selected === a.threadId ? null : a.threadId); } }}>
              <title>{`${a.title} · ${a.project} · ${STATUS_LABEL[a.status] || a.status}`}</title>
              <circle r={nodeR + 10} className="qm-halo" />
              {a.alert && <circle r={nodeR + 5} className="qm-alert" />}
              <circle r={nodeR} className="qm-anode" />
              <text className="qm-ainit" dy="4.5" style={{ fontSize: nodeR < 17 ? 11 : 13 }}>{initials(a)}</text>
              {(!crowded || isLive(a.status) || selected === a.threadId || hover === id) &&
                <text className={cx('qm-alabel', crowded && 'float')} dy={below ? nodeR + 19 : -(nodeR + 9)}>{clip(a.title, 24)}</text>}
            </g>
          );
        })}
      </svg>
      <div className="qm-core-av" style={{ left: `${(CX / W) * 100}%`, top: `${(CY / H) * 100}%`, width: `${(96 / W) * 100}%` }}>
        <Avatar3D size="100%" live={anyLive} tilt title={`Dnyan AI on ${hostLabel}`} />
      </div>
    </div>
  );
}
