'use client';
// Orbital Flow 2D connection map: Host/Agent Core → Category Cards → Curved Arc of Items → Frosted Glass Inspector.
import { useMemo, useState } from 'react';
import { cx } from '@/lib/format';
import Avatar3D from './Avatar3D';
import { FlowShell, KindIcon, useFlowState } from './FlowInspector';
import { bezierFlow, clipLabel, computeFlowLayout, isLiveStatus } from '@/lib/flowMap';

type Props = {
  tracing?:boolean; historyMode?:boolean;
  agents: any[];
  targets: any[];
  links: any[];
  feed: any[];
  selected: string | null;
  focus: string | null;
  onSelect: (id: string | null) => void;
  onFocus: (id: string | null) => void;
  onOpenTimeline: (id: string) => void;
  hostLabel?: string;
};

export default function FlowMap({
  agents,
  targets,
  links,
  feed,
  selected,
  focus,
  onSelect,
  onFocus,
  onOpenTimeline,
  historyMode,tracing,
  hostLabel = 'localhost',
}: Props) {
  const [zoom, setZoom] = useState(1);
  const flow = useFlowState({ tracing,agents, targets, links, feed, selected, focus });
  const { categories, activeCategory, paged, itemId, setItemId, hoverId, setHoverId, selectCategory } = flow;
  const visibleItems = paged.items;

  const layout = useMemo(
    () => computeFlowLayout(categories.length, visibleItems.length),
    [categories.length, visibleItems.length],
  );

  const selectedAgent = selected ? agents.find(a => a.threadId === selected) : null;
  const anyLive = agents.some(a => isLiveStatus(a.status));
  const activeCatIndex = activeCategory ? categories.findIndex(c => c.id === activeCategory.id) : -1;
  const activeCatBox = activeCatIndex >= 0 ? layout.categories[activeCatIndex] : null;

  const pctX = (x: number) => `${(x / layout.width) * 100}%`;
  const pctY = (y: number) => `${(y / layout.height) * 100}%`;

  return (
    <FlowShell
      flow={flow} historyMode={historyMode} onSelect={onSelect}
      onFocus={onFocus}
      onOpenTimeline={onOpenTimeline}
      onZoomIn={() => setZoom(z => Math.min(1.4, Number((z + 0.12).toFixed(2))))}
      onZoomOut={() => setZoom(z => Math.max(0.76, Number((z - 0.12).toFixed(2))))}
      onResetZoom={() => setZoom(1)}
      showReset={zoom !== 1}
    >
      <div className="fmap-stage" style={{ transform: `scale(${zoom})` }}>
        <svg
          className="fmap-svg"
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          preserveAspectRatio="xMidYMid meet"
          aria-hidden
        >
          <defs>
            <radialGradient id="fm-core-aura" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="rgba(139, 92, 246, 0.36)" />
              <stop offset="55%" stopColor="rgba(56, 189, 248, 0.10)" />
              <stop offset="100%" stopColor="rgba(10, 14, 22, 0)" />
            </radialGradient>
            <radialGradient id="fm-anchor-glow" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="rgba(253, 224, 71, 0.95)" />
              <stop offset="40%" stopColor="rgba(251, 146, 60, 0.45)" />
              <stop offset="100%" stopColor="rgba(251, 146, 60, 0)" />
            </radialGradient>
            <linearGradient id="fm-spline-hot" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="rgba(253, 224, 71, 0.9)" />
              <stop offset="45%" stopColor="rgba(226, 232, 240, 0.55)" />
              <stop offset="100%" stopColor="rgba(148, 163, 184, 0.72)" />
            </linearGradient>
          </defs>

          <circle cx={layout.core.x} cy={layout.core.y} r={168} fill="url(#fm-core-aura)" />
          <circle cx={layout.core.x} cy={layout.core.y} r={118} className="fm-ring outer" />
          <circle cx={layout.core.x} cy={layout.core.y} r={96} className="fm-ring mid" />
          <circle cx={layout.core.x} cy={layout.core.y} r={62} className={cx('fm-ring inner', anyLive && 'live')} />

          {layout.categories.map((box, idx) => {
            const cat = categories[idx];
            const isSel = activeCategory?.id === cat.id;
            const d = bezierFlow(
              layout.core.x + layout.core.radius - 4,
              layout.core.y,
              box.x,
              box.y + box.height / 2,
              0.45,
            );
            return (
              <path
                key={'cc-' + cat.id}
                d={d}
                className={cx('fm-spline-core', isSel && 'sel', cat.liveCount > 0 && 'live')}
              />
            );
          })}

          {activeCatBox && layout.items.map((pt, idx) => {
            const it = visibleItems[idx];
            if (!it) return null;
            const isActive = (hoverId || itemId) === it.id;
            const sx = activeCatBox.x + activeCatBox.width;
            const sy = activeCatBox.y + activeCatBox.height / 2;
            const d = bezierFlow(sx, sy, pt.x - 6, pt.y, 0.54);
            return (
              <g key={'ci-' + it.id}>
                <path
                  d={d}
                  stroke={isActive ? 'url(#fm-spline-hot)' : undefined}
                  className={cx('fm-spline-item', 'k-' + it.kind, it.live && 'live', isActive && 'sel')}
                />
                {it.live && (
                  <circle r={2.4} className="fm-photon">
                    <animateMotion dur="2.3s" repeatCount="indefinite" path={d} />
                  </circle>
                )}
              </g>
            );
          })}

          {activeCatBox && visibleItems.length > 0 && (
            <g transform={`translate(${activeCatBox.x + activeCatBox.width},${activeCatBox.y + activeCatBox.height / 2})`}>
              <circle r={18} fill="url(#fm-anchor-glow)" />
              <circle r={3.5} fill="#fef08a" />
            </g>
          )}
        </svg>

        <button
          type="button"
          className={cx('fmap-core', anyLive && 'live', selectedAgent && 'filtered')}
          style={{ left: pctX(layout.core.x), top: pctY(layout.core.y) }}
          onClick={() => onSelect(null)}
          title={selectedAgent ? `Filtered on ${selectedAgent.title} (click to show all)` : `Host ${hostLabel}`}
        >
          <div className="fmap-core-orb">
            <Avatar3D size={46} live={anyLive} tilt title={hostLabel} />
          </div>
          <div className="fmap-core-title">{clipLabel(selectedAgent ? selectedAgent.title : hostLabel, 18)}</div>
          <div className="fmap-core-sub">
            {agents.length} agent{agents.length === 1 ? '' : 's'} · {targets.length} targets
          </div>
          <span className={cx('fmap-core-pill', anyLive && 'live')}>
            {anyLive ? `${agents.filter(a => isLiveStatus(a.status)).length} LIVE` : 'STANDBY'}
          </span>
        </button>

        {categories.map((cat, idx) => {
          const box = layout.categories[idx];
          if (!box) return null;
          const isSel = activeCategory?.id === cat.id;
          return (
            <button
              key={cat.id}
              type="button"
              className={cx('fmap-cat', 'k-' + cat.kind, isSel && 'sel', cat.liveCount > 0 && 'live')}
              style={{
                left: pctX(box.x),
                top: pctY(box.y + box.height / 2),
                width: `${(box.width / layout.width) * 100}%`,
              }}
              onClick={() => selectCategory(cat.id)}
            >
              <div className="fmap-cat-top">
                <span className="fmap-cat-ic"><KindIcon kind={cat.kind} size={13} /></span>
                <span className="fmap-cat-num">{cat.count}</span>
                {cat.liveCount > 0 && <span className="fmap-live-dot" title={`${cat.liveCount} live`} />}
              </div>
              <div className="fmap-cat-label">{cat.label}</div>
            </button>
          );
        })}

        {visibleItems.map((it, idx) => {
          const pt = layout.items[idx];
          if (!pt) return null;
          const isSel = (hoverId || itemId) === it.id;
          return (
            <button
              key={it.id}
              type="button"
              className={cx('fmap-node', 'k-' + it.kind, isSel && 'sel', it.live && 'live', it.risk && 'risk')}
              style={{ left: pctX(pt.x), top: pctY(pt.y) }}
              onMouseEnter={() => setHoverId(it.id)}
              onMouseLeave={() => setHoverId(null)}
              onClick={() => setItemId(it.id)}
            >
              <span className="fmap-node-dot" aria-hidden />
              <span className="fmap-node-text">
                <span className="fmap-node-title">{clipLabel(it.label, 22)}</span>
                <span className="fmap-node-sub">{clipLabel(it.subtitle, 26)}</span>
              </span>
              <span className="fmap-node-bars" aria-hidden>
                {it.bars.map((b, bi) => (
                  <span
                    key={bi}
                    className={cx('fmap-nbar', it.risk && bi === 3 && 'risk', it.live && bi >= 2 && 'live')}
                    style={{ width: `${Math.round(6 + b * 10)}px`, opacity: 0.4 + b * 0.6 }}
                  />
                ))}
              </span>
            </button>
          );
        })}
      </div>
    </FlowShell>
  );
}
