'use client';
// Shared state hook, top controls, pagination, and frosted glass inspector panel for Flow 2D and Flow 3D maps.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Activity, ArrowRight, Bot, ChevronLeft, ChevronRight, Cloud, Cpu, Database, FileCode2,
  GitBranch, Globe, HardDrive, Layers, MessageSquare, RotateCcw, Search, Server, ShieldAlert,
  Sparkles, Terminal, User, Wrench, X, ZoomIn, ZoomOut,
} from 'lucide-react';
import { ago, cx } from '@/lib/format';
import {
  buildFlowCategories,
  clipLabel,
  computeInspectorData,
  filterFlowCategories,
  MAX_ITEMS_PER_ARC,
  paginateFlowItems,
  type FlowCategory,
  type FlowItem,
} from '@/lib/flowMap';

export function KindIcon({ kind, size = 14 }: { kind: string; size?: number }) {
  switch (kind) {
    case 'aws': return <Cloud size={size} />;
    case 'server': return <Server size={size} />;
    case 'mcp': return <Wrench size={size} />;
    case 'web': return <Globe size={size} />;
    case 'files': return <FileCode2 size={size} />;
    case 'git': return <GitBranch size={size} />;
    case 'shell': return <Terminal size={size} />;
    case 'docker': return <HardDrive size={size} />;
    case 'db': return <Database size={size} />;
    case 'whatsapp': return <MessageSquare size={size} />;
    case 'human': return <User size={size} />;
    case 'agent': return <Bot size={size} />;
    case 't3': return <Cpu size={size} />;
    case 'service': return <Activity size={size} />;
    default: return <Layers size={size} />;
  }
}

export function useFlowState({
  tracing,
  agents,
  targets,
  links,
  feed,
  selected,
  focus,
}: {
  tracing?:boolean;
  agents: any[];
  targets: any[];
  links: any[];
  feed: any[];
  selected: string | null;
  focus: string | null;
}) {
  const [liveOnly, setLiveOnly] = useState(false);
  const [query, setQuery] = useState('');
  const [catId, setCatId] = useState<string>('');
  const [itemId, setItemId] = useState<string | null>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [page, setPage] = useState(0);

  const rawCategories = useMemo(
    () => buildFlowCategories(agents, targets, links, tracing?null:selected, liveOnly),
    [agents, targets, links, selected, liveOnly,tracing],
  );
  const categories = useMemo(
    () => filterFlowCategories(rawCategories, query),
    [rawCategories, query],
  );

  const applied=useRef('');
  useEffect(()=>{
    applied.current='';
    if(focus || selected){setLiveOnly(false);setQuery('');}
  },[focus,selected]);
  useEffect(() => {
    const targetKey = focus?'t:'+focus:selected?'a:'+selected:'';
    if (targetKey && applied.current!==targetKey) {
      const ownerCat = categories.find(c => c.items.some(i => i.id === targetKey));
      if (ownerCat) {
        applied.current=targetKey;
        const idx = ownerCat.items.findIndex(i => i.id === targetKey);
        setCatId(ownerCat.id);
        setItemId(targetKey);
        if (idx >= 0) setPage(Math.floor(idx / MAX_ITEMS_PER_ARC));
        return;
      }
    }
    if (!categories.length) {
      setCatId('');
      setItemId(null);
      setPage(0);
      return;
    }
    const activeCat = categories.find(c => c.id === catId) || categories[0];
    if (activeCat.id !== catId) {
      setCatId(activeCat.id);
      setPage(0);
    }
    if (!itemId || !activeCat.items.some(i => i.id === itemId)) {
      setItemId(activeCat.items[0]?.id || null);
    }
  }, [focus, selected, categories, catId, itemId]);

  const activeCategory: FlowCategory | null = useMemo(
    () => categories.find(c => c.id === catId) || categories[0] || null,
    [categories, catId],
  );

  const paged = useMemo(
    () => paginateFlowItems(activeCategory ? activeCategory.items : [], page, MAX_ITEMS_PER_ARC),
    [activeCategory, page],
  );

  useEffect(()=>{
    if(paged.page!==page)setPage(paged.page);
    if(itemId && !paged.items.some(item=>item.id===itemId) && paged.items.length) setItemId(paged.items[0].id);
  },[page,paged]);
  const inspectedItem: FlowItem | null = useMemo(() => {
    const id = hoverId || itemId;
    if (!id) return paged.items[0] || null;
    for (const c of categories) {
      const found = c.items.find(i => i.id === id);
      if (found) return found;
    }
    return paged.items[0] || null;
  }, [hoverId, itemId, categories, paged.items]);

  const inspector = useMemo(
    () => computeInspectorData(inspectedItem, agents, targets, links, feed),
    [inspectedItem, agents, targets, links, feed],
  );

  const selectCategory = (id: string) => {
    const cat = categories.find(c => c.id === id);
    setCatId(id);
    setPage(0);
    setItemId(cat?.items[0]?.id || null);
  };

  const activity = useMemo(()=>feed.filter(e=>inspector.agentId ? e.threadId===inspector.agentId :
    inspector.targetId && e.target?.id===inspector.targetId),[feed,inspector]);
  const owners=agents.filter(a=>links.some(l=>l.target===inspector.targetId && l.agent===a.threadId));
  return {
    owners,activity,selected,
    liveOnly,
    setLiveOnly,
    query,
    setQuery,
    rawCategories,
    categories,
    activeCategory,
    paged,
    setPage,
    itemId,
    setItemId,
    hoverId,
    setHoverId,
    inspectedItem,
    inspector,
    selectCategory,
  };
}

export function FlowShell({
  historyMode,onSelect,
  flow,
  onFocus,
  onOpenTimeline,
  onZoomIn,
  onZoomOut,
  onResetZoom,
  showReset,
  children,
}: {
  historyMode?:boolean; onSelect:(id:string|null)=>void;
  flow: ReturnType<typeof useFlowState>;
  onFocus: (id: string | null) => void;
  onOpenTimeline: (agentId: string) => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onResetZoom: () => void;
  showReset: boolean;
  children: ReactNode;
}) {
  const { liveOnly, setLiveOnly, query, setQuery, rawCategories, categories, paged, setPage, inspector } = flow;

  return (
    <div className="fmap-shell">
      <div className="fmap-canvas-area">
        <div className="fmap-top-ctrl" role="toolbar" aria-label="Flow map controls">
          <div className="fmap-pill-group">
            <button
              type="button"
              className={cx('fmap-ctrl-btn', !liveOnly && 'on')}
              onClick={() => setLiveOnly(false)}
              title="Show all targets and agents in window"
            >
              All ({rawCategories.reduce((s, c) => s + c.count, 0)})
            </button>
            <button
              type="button"
              className={cx('fmap-ctrl-btn', liveOnly && 'on')}
              onClick={() => setLiveOnly(true)}
              title="Show only active / live nodes"
            >
              Live ({rawCategories.reduce((s, c) => s + c.liveCount, 0)})
            </button>
          </div>
          <div className="fmap-pill-group">
            <button type="button" className="fmap-ctrl-btn icon" onClick={onZoomIn} aria-label="Zoom in" title="Zoom in">
              <ZoomIn size={13} />
            </button>
            <button type="button" className="fmap-ctrl-btn icon" onClick={onZoomOut} aria-label="Zoom out" title="Zoom out">
              <ZoomOut size={13} />
            </button>
            {showReset && (
              <button type="button" className="fmap-ctrl-btn icon" onClick={onResetZoom} aria-label="Reset view" title="Reset view">
                <RotateCcw size={13} />
              </button>
            )}
          </div>
        </div>

        <div className="fmap-stage-wrap">
          {children}
          {!categories.length && (
            <div className="fmap-empty">
              {query ? `No nodes match "${query}".` : 'No matching connections in this window.'}
            </div>
          )}
          {paged.pages > 1 && (
            <div className="fmap-pager" role="navigation" aria-label="Category items pages">
              <button
                type="button"
                className="fmap-pager-btn"
                disabled={paged.page === 0}
                onClick={() => setPage(p => Math.max(0, p - 1))}
                aria-label="Previous items"
              >
                <ChevronLeft size={12} />
              </button>
              <span>{paged.start + 1}–{paged.end} of {paged.total}</span>
              <button
                type="button"
                className="fmap-pager-btn"
                disabled={paged.page >= paged.pages - 1}
                onClick={() => setPage(p => Math.min(paged.pages - 1, p + 1))}
                aria-label="Next items"
              >
                <ChevronRight size={12} />
              </button>
            </div>
          )}
        </div>
      </div>

      <aside className="fmap-inspector" aria-label="Selected connection inspector">
        <div className={cx('fmap-ins-card', 't-' + inspector.statusTone)}>
          <div className="fmap-ins-head">
            <span className={cx('fmap-ins-kind', 'k-' + inspector.kind)}>
              <KindIcon kind={inspector.kind} size={13} /> {inspector.categoryLabel}
            </span>
            <span className="fmap-ins-badges">
              {inspector.risk && (
                <span className="fmap-ins-risk" title="Restricted resource">
                  <ShieldAlert size={11} /> Restricted
                </span>
              )}
              <span className={cx('fmap-status-badge', inspector.statusTone)}>{inspector.statusText}</span>
            </span>
          </div>

          <small className="muted">Connections › {flow.activeCategory?.label} › {inspector.title}</small>
          <h3 className="fmap-ins-title" title={inspector.title}>{inspector.title}</h3>

          <div className="fmap-ins-status-row">
            <span className="fmap-ins-time">{inspector.lastAt ? `Updated ${ago(inspector.lastAt)}` : 'In window'}</span>
            {!historyMode && (inspector.targetId || inspector.agentId) && (
              <button
                type="button"
                className="fmap-explore-btn"
                onClick={() => {
                  if (inspector.targetId) onFocus(inspector.targetId);
                  else if (inspector.agentId) onOpenTimeline(inspector.agentId);
                }}
              >
                {inspector.targetId ? 'Inspect actions' : 'Open timeline'} <ArrowRight size={12} />
              </button>
            )}
          </div>

          <div className="map-inspect">
            {inspector.agentId && <button className="btn small" onClick={()=>onSelect(flow.selected===inspector.agentId?null:inspector.agentId)}>{flow.selected===inspector.agentId?'Show all agents':'Focus agent'}</button>}
            {historyMode && inspector.targetId && <button className="btn small" onClick={()=>onFocus(inspector.targetId)}>Focus resource</button>}
            {!!flow.owners.length && <details><summary>{flow.owners.length} connected agents</summary>
              {flow.owners.map(a=><button className="map-row" key={a.threadId} onClick={()=>onSelect(a.threadId)}>{a.title}</button>)}
            </details>}
            <details><summary>Activity · {flow.activity.filter(e=>['completed','succeeded','success'].includes(e.status) && e.kind!=='error').length} succeeded · {flow.activity.filter(e=>e.kind==='error'||e.status==='failed').length} failed</summary>
              <small>Recorded events with explicit outcomes in the available feed</small>
              {flow.activity.slice(0,50).map((e,i)=><p key={i}>{new Date(e.at).toLocaleString()} · {e.verb} {e.label} · {e.status || e.kind}</p>)}
            </details>
          </div>
          <div className="fmap-rate-card">
            <div className="fmap-rate-top">
              <span className="fmap-rate-label">{inspector.rateLabel}</span>
              <span className="fmap-rate-badge">Telemetry</span>
            </div>
            <div className="fmap-rate-body">
              <span className="fmap-rate-num">{inspector.ratePct}%</span>
              <div className="fmap-spark" aria-hidden>
                {inspector.sparkline.map((bar, i) => (
                  <span
                    key={i}
                    className={cx('fmap-spark-bar', bar.tone)}
                    style={{ height: `${Math.round(bar.h * 100)}%` }}
                  />
                ))}
              </div>
            </div>
          </div>

          <div className="fmap-tiles">
            {inspector.tiles.map(t => (
              <div key={t.label} className="fmap-tile">
                <div className="fmap-tile-val" title={t.value}>{clipLabel(t.value, 16)}</div>
                <div className="fmap-tile-lbl">{t.label}</div>
                {t.sub && <div className="fmap-tile-sub">{t.sub}</div>}
              </div>
            ))}
          </div>

          <div className="fmap-analysis">
            <div className="fmap-analysis-head">
              <Sparkles size={12} /> <span>{inspector.analysisTitle}</span>
            </div>
            <p className="fmap-analysis-text">{inspector.analysisText}</p>
            {inspector.bullets.length > 0 && (
              <ul className="fmap-analysis-list">
                {inspector.bullets.map((b, i) => (
                  <li key={i} className="fmap-analysis-item">
                    <span className={cx('fmap-ev-dot', 'ev-' + (b.kind || 'do'))} aria-hidden />
                    <div className="fmap-ev-body">
                      <div className="fmap-ev-text" title={b.text}>{clipLabel(b.text, 96)}</div>
                      {(b.actor || b.at) && (
                        <div className="fmap-ev-meta">
                          {b.actor && <span>{b.actor}</span>}
                          {b.actor && b.at && <span>·</span>}
                          {b.at && <span>{ago(b.at)}</span>}
                        </div>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        <div className="fmap-search-bar">
          <Search size={14} className="fmap-search-ic" />
          <input
            type="search"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="Filter nodes, agents, targets…"
            aria-label="Filter Flow map nodes"
          />
          {query && (
            <button type="button" className="fmap-search-clear" onClick={() => setQuery('')} aria-label="Clear filter">
              <X size={13} />
            </button>
          )}
        </div>
      </aside>
    </div>
  );
}
