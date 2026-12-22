'use client';
import { useState } from 'react';
import { Atom, ChevronRight, Maximize2, Minimize2, Pencil, Shuffle, X } from 'lucide-react';
import Avatar3D from '@/components/Avatar3D';
import { cx } from '@/lib/format';
import { routeId, type Route } from './ProviderRoutes';
import type { Sel } from './ProviderPicker';

export type AccountNode = { id: string; label: string; state: string; status: string; active: boolean };
export type MapFocus = { account: string } | { route: string } | null;
type Step = { target: Sel; primary: boolean };
export type Connection = { route: Route; id: string; steps: Step[]; source: string; off: boolean };

// Saved configuration only. Runtime pauses, local defaults and chat overrides
// are resolved by the existing preview when the user opens the editor.
export function connections(routes: Route[]): Connection[] {
  const global = routes.find(r => r.key === 'global')?.value;
  const read = routes.find(r => r.key === 'brainRead')?.value;
  return routes.map(route => {
    let { primary, fallbacks = [] } = route.value;
    let source = '';
    if (route.project && global) {
      source = primary ? 'WhatsApp backups' : 'WhatsApp tasks';
      primary = primary || global.primary;
      fallbacks = [...(global.fallbacks || []), ...(global.primary ? [global.primary] : [])];
    } else if (!primary && (route.key === 'brainLearn' || route.key === 'brainQa') && read?.primary) {
      source = 'Brain read';
      primary = read.primary;
      fallbacks = read.fallbacks || [];
    } else if (!primary) {
      source = 'Local defaults';
    }
    const ordered = [primary, ...fallbacks];
    const steps: Step[] = [];
    ordered.forEach((target, i) => {
      if (!target || steps.some(s => s.target.provider === target.provider && s.target.model === target.model)) return;
      steps.push({ target, primary: i === 0 });
    });
    return { route, id: routeId(route), steps, source, off: route.value.enabled === false };
  });
}

const stars = Array.from({ length: 72 }, (_, i) => ({
  x: (i * 313) % 900, y: (i * i * 31 + i * 103) % 360,
}));
const clip = (name: string) => name.replace(/_([a-f0-9]{8})-[a-f0-9-]{27}$/i, ' · $1');

export function ProviderMap({ accounts, routes, focus, select, expanded, toggle }: {
  accounts: AccountNode[]; routes: Connection[]; focus: MapFocus;
  select: (value: MapFocus) => void; expanded: boolean; toggle: () => void;
}) {
  const [primaryOnly, setPrimaryOnly] = useState(false);
  const [hover, setHover] = useState<MapFocus>(null);
  const active = hover || focus;
  const account = active && 'account' in active ? active.account : null;
  const route = active && 'route' in active ? active.route : null;
  const n = accounts.length;
  const height = Math.max(270, Math.ceil(routes.length / 2) * 42, n * 33);
  const mid = height / 2;
  const nodes = accounts.map((a, i) => {
    const angle = 2 * Math.PI * i / n - Math.PI / 2;
    return { ...a, x: 450 + 186 * Math.cos(angle), y: mid + (mid - 57) * Math.sin(angle) };
  });
  const left = Math.ceil(routes.length / 2);
  const tasks = routes.map((r, i) => {
    const right = i >= left;
    const t = ((right ? i - left : i) + .5) / (right ? routes.length - left : left);
    const inset = 39 * Math.cos(Math.PI * t) ** 2;
    return { ...r, x: right ? 746 - inset : 154 + inset, y: height * t, right };
  });
  const links = tasks.flatMap(t => nodes.flatMap(a => {
    const pair = t.steps.filter(s => s.target.provider === a.id);
    if (!pair.length || (!pair[0].primary && primaryOnly)) return [];
    return [{ a, t, primary: pair[0].primary, highlight: t.id === route || a.id === account }];
  }));
  const related = links.filter(l => l.highlight);
  const chosen = focus && 'account' in focus ? accounts.find(a => a.id === focus.account) : null;
  const picked = focus && 'route' in focus ? routes.find(r => r.id === focus.route) : null;
  const listed = picked ? [picked] : chosen ? routes.filter(r => r.steps.some(s => s.target.provider === chosen.id)) : routes;
  const position = (x: number, y: number) => ({ left: x / 9 + '%', top: y * 100 / height + '%' });
  return <>
    <section className="panel qpanel pm-map">
      <div className="panel-head">
        <h2 className="qtitle"><Atom size={18} /> Connection map</h2>
        <div className="btn-row">
          <div className="seg" role="group" aria-label="Visible connections">
            {['All links', 'Primary only'].map((name, i) =>
              <button key={name} className={primaryOnly === !!i ? 'on' : ''} aria-pressed={primaryOnly === !!i}
                onClick={() => setPrimaryOnly(!!i)}>{name}</button>)}
          </div>
          <button className="btn ghost icon small" onClick={toggle} aria-pressed={expanded}
            aria-label={expanded ? 'Show account cards' : 'Expand connection map'} title={expanded ? 'Show account cards' : 'Expand map'}>
            {expanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
          </button>
        </div>
      </div>
      <div className="pm-scroll qmap-wrap" tabIndex={0} aria-label="Saved provider connections">
        <div className="pm-space" style={{ minHeight: height, minWidth: Math.max(740, n * 92) }}
          onClick={e => { if (e.currentTarget === e.target) select(null); }}>
          <svg viewBox={`0 0 900 ${height}`} preserveAspectRatio="none" aria-hidden="true">
            <g className="qm-stars">{stars.map(({x, y}, i) => <circle key={i} cx={x} cy={y * height / 360} r={i % 3 === 0 ? 1.4 : .8} opacity=".36" />)}</g>
            <ellipse className="qm-orbit" cx="450" cy={mid} rx="186" ry={mid - 57} />
            <ellipse className="qm-orbit" cx="450" cy={mid} rx="243" ry={mid - 15} />
            {nodes.map(a => <path key={a.id} className={cx('qm-core-link', a.active && 'live')} d={`M450 ${mid}L${a.x} ${a.y}`} />)}
            {links.map(({a,t,primary,highlight}) => {
              const bend = (t.x - a.x) * .52;
              return <path key={JSON.stringify([t.id,a.id])} className={cx('pm-link', primary && 'primary', highlight && 'highlight', active && !highlight && 'dim', t.off && 'off')}
                d={`M${a.x} ${a.y} C${a.x + bend} ${a.y} ${t.x - bend} ${t.y} ${t.x} ${t.y}`} />;
            })}
          </svg>
          <div className="pm-core"><Avatar3D size={55} live={accounts.some(a => a.active)} tilt /></div>
          {nodes.map(a => {
            const selected = chosen?.id === a.id;
            return <button type="button" key={a.id} style={position(a.x, a.y)}
              className={cx('pm-account', 's-' + a.state, 'qm-agent', selected && 'sel', active && a.id !== account && !related.some(l => l.a === a) && 'dim')}
              aria-pressed={selected} aria-label={'Provider ' + a.id} title={a.id + ' · ' + a.status}
              onMouseEnter={() => setHover({account: a.id})} onMouseLeave={() => setHover(null)}
              onClick={() => select(selected ? null : {account: a.id})}>
              <span className={cx('orb', a.active && 's-working')} /><span>{clip(a.label)}</span>
            </button>;
          })}
          {tasks.map(t => {
            const selected = t.id === picked?.id;
            return <button type="button" key={t.id} style={position(t.x, t.y)} aria-pressed={selected}
              className={cx('pm-task qm-target', t.right && 'right', selected && 'focus', t.off && 'off',
                active && route !== t.id && !related.some(l => l.t === t) && 'dim')}
              onMouseEnter={() => setHover({route:t.id})} onMouseLeave={() => setHover(null)}
              onClick={() => select(selected ? null : {route:t.id})}
              title={(t.route.project ? 'Project · ' : '') + t.route.name + (t.source ? ' · ' + t.source : '')}>
              <span>{t.route.name}</span><i />
            </button>;
          })}
        </div>
      </div>
      <div className="pm-legend"><span>Primary</span>{!primaryOnly && <span>Backup</span>}<small>Saved routes · select a node to trace it</small></div>
    </section>
    <section className="panel pm-inspector">
      <div className="panel-head">
        <h2 className="qtitle"><Shuffle size={16} /> {chosen ? clip(chosen.label) : 'Saved routes'} <small>{listed.length}</small></h2>
        {focus && <button className="btn ghost small" onClick={() => select(null)}><X size={13}/> Clear</button>}
      </div>
      <div className="pm-routes">
        {!listed.length && <p className="muted small">No saved routes use this account.</p>}
        {listed.map(t => {
          const first = t.steps.find(s => s.primary);
          const here = chosen && t.steps.find(s => s.target.provider === chosen.id);
          const isOpen = picked?.id === t.id;
          return <div className="pm-route" key={t.id}>
            <button type="button" className="pm-pick" aria-expanded={isOpen} onClick={() => select(isOpen ? null : {route:t.id})}>
              <span><strong>{t.route.name}</strong><small>{here ? (here.primary ? 'Primary' : 'Backup') + ' · ' + here.target.model :
                first ? first.target.model : t.source}</small></span>
              {t.route.project && <small>Project</small>}<ChevronRight size={15}/>
            </button>
            {isOpen && <div className="pm-chain">
              {t.source && <small>{t.source}</small>}
              {t.steps.map(({target, primary}, i) =>
                <button type="button" key={i} className={primary ? 'primary' : undefined} onClick={() => select({account:target.provider})}>
                  <small>{primary ? 'Primary' : 'Backup ' + (first ? i : i + 1)}</small>
                  <strong>{target.model}</strong><span>{target.provider}</span>
                </button>)}
              <a className="btn small" href={'#providers/providers/' + encodeURIComponent(t.id)}><Pencil size={13} /> Edit route</a>
            </div>}
          </div>;
        })}
      </div>
    </section>
  </>;
}
