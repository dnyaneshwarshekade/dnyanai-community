// Pure graph grouping, curved arc geometry, filtering, and inspector metrics for the Orbital Flow Map.
// Shared by FlowMap.tsx and unit-tested directly in test/flow-map.test.js.

export const KIND_LABEL: Record<string, string> = {
  aws: 'AWS accounts',
  server: 'Servers',
  mcp: 'MCP & tools',
  web: 'Web',
  files: 'Files & repos',
  git: 'GitHub',
  shell: 'Local shell',
  docker: 'Containers',
  db: 'Databases',
  whatsapp: 'WhatsApp',
  human: 'You',
  agent: 'Sub-agents',
  t3: 'T3 Code',
  skill: 'Skills',
  service: 'Services',
};

export const STATUS_LABEL: Record<string, string> = {
  working: 'Working',
  thinking: 'Thinking',
  asking: 'Asking you',
  done: 'Done',
  failed: 'Failed',
  stopped: 'Stopped',
  idle: 'Idle',
};

export const isLiveStatus = (s: string) => s === 'working' || s === 'thinking' || s === 'asking';

export interface FlowItem {
  id: string;
  itemType: 'agent' | 'target';
  kind: string;
  label: string;
  subtitle: string;
  count: number;
  live: boolean;
  risk: boolean;
  status: string;
  lastAt: string;
  /** 4 normalized segments (0..1) for the compact right-hand indicator bars */
  bars: [number, number, number, number];
  /** Raw id: threadId for agents, target.id for targets */
  rawId: string;
}

export interface FlowCategory {
  id: string;
  label: string;
  kind: string;
  count: number;
  liveCount: number;
  totalCalls: number;
  items: FlowItem[];
}

export interface Point {
  x: number;
  y: number;
}

export interface FlowLayout {
  width: number;
  height: number;
  core: Point & { radius: number };
  categories: (Point & { id: string; width: number; height: number })[];
  items: (Point & { id: string; t: number })[];
}

export interface InspectorBullet {
  text: string;
  actor?: string;
  at?: string;
  kind?: string;
}

export interface InspectorData {
  title: string;
  categoryLabel: string;
  kind: string;
  statusText: string;
  statusTone: 'live' | 'warn' | 'bad' | 'ok' | 'idle';
  lastAt: string;
  risk: boolean;
  rateLabel: string;
  ratePct: number;
  sparkline: { h: number; tone: 'ok' | 'warn' | 'bad' }[];
  tiles: { label: string; value: string; sub?: string }[];
  analysisTitle: string;
  analysisText: string;
  bullets: InspectorBullet[];
  targetId?: string;
  agentId?: string;
}

const MAX_CATEGORIES = 5;
export const MAX_ITEMS_PER_ARC = 8;

export function paginateFlowItems(items: FlowItem[], page: number, pageSize = MAX_ITEMS_PER_ARC) {
  const total = items.length;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(page, pages - 1));
  const start = safePage * pageSize;
  return {
    items: items.slice(start, start + pageSize),
    page: safePage,
    pages,
    start,
    end: Math.min(total, start + pageSize),
    total,
  };
}

export function clipLabel(s: string, n: number): string {
  const txt = String(s || '');
  return txt.length > n ? txt.slice(0, Math.max(1, n - 1)) + '…' : txt;
}

function normalizeBars(count: number, maxCount: number, live: boolean, risk: boolean, hasError: boolean): [number, number, number, number] {
  const ratio = Math.min(1, Math.sqrt(Math.max(1, count) / Math.max(1, maxCount)));
  return [
    Math.max(0.25, ratio),
    Math.max(0.15, ratio * 0.85),
    live ? 1 : Math.max(0.15, ratio * 0.6),
    hasError || risk ? 0.95 : live ? 0.8 : Math.max(0.12, ratio * 0.45),
  ];
}

export function buildFlowCategories(
  agents: any[],
  targets: any[],
  links: any[],
  selectedAgentId: string | null = null,
  liveOnly = false,
): FlowCategory[] {
  const agentFilter = selectedAgentId ? agents.find(a => a.threadId === selectedAgentId) : null;
  const linkedTargetIds = agentFilter
    ? new Set(links.filter(l => l.agent === selectedAgentId).map(l => l.target))
    : null;

  const filteredTargets = (targets || []).filter(t => {
    if (linkedTargetIds && !linkedTargetIds.has(t.id)) return false;
    if (liveOnly && !t.active) return false;
    return true;
  });

  const maxTargetCount = Math.max(1, ...filteredTargets.map(t => t.count || 1));

  // Target kind groups
  const byKind = new Map<string, FlowItem[]>();
  for (const t of filteredTargets) {
    const k = t.kind || 'files';
    const agentNames = (t.agents || []).length;
    const item: FlowItem = {
      id: 't:' + t.id,
      rawId: t.id,
      itemType: 'target',
      kind: k,
      label: t.label || t.id,
      subtitle: `${t.count || 0} call${t.count === 1 ? '' : 's'} · ${agentNames} agent${agentNames === 1 ? '' : 's'}`,
      count: t.count || 0,
      live: !!t.active,
      risk: !!t.risk,
      status: t.active ? 'live' : 'idle',
      lastAt: t.lastAt || '',
      bars: normalizeBars(t.count || 1, maxTargetCount, !!t.active, !!t.risk, false),
    };
    const arr = byKind.get(k) || [];
    arr.push(item);
    byKind.set(k, arr);
  }

  const kindCats: FlowCategory[] = [];
  for (const [k, items] of byKind.entries()) {
    items.sort((a, b) => Number(b.live) - Number(a.live) || b.count - a.count || a.label.localeCompare(b.label));
    kindCats.push({
      id: 'kind:' + k,
      kind: k,
      label: KIND_LABEL[k] || k,
      count: items.length,
      liveCount: items.filter(i => i.live).length,
      totalCalls: items.reduce((s, i) => s + i.count, 0),
      items,
    });
  }
  kindCats.sort((a, b) => Number(b.liveCount > 0) - Number(a.liveCount > 0) || b.totalCalls - a.totalCalls || b.count - a.count);

  // Agents group
  const visibleAgents = (agents || []).filter(a => {
    if (agentFilter && a.threadId !== agentFilter.threadId && a.parentThreadId !== agentFilter.threadId) return false;
    if (liveOnly && !isLiveStatus(a.status)) return false;
    return true;
  });
  const maxAgentOps = Math.max(
    1,
    ...visibleAgents.map(a => (a.counts?.commands || 0) + (a.counts?.tools || 0) + (a.counts?.files || 0) + (a.counts?.web || 0)),
  );
  const agentItems: FlowItem[] = visibleAgents
    .map(a => {
      const ops = (a.counts?.commands || 0) + (a.counts?.tools || 0) + (a.counts?.files || 0) + (a.counts?.web || 0);
      const live = isLiveStatus(a.status);
      return {
        id: 'a:' + a.threadId,
        rawId: a.threadId,
        itemType: 'agent' as const,
        kind: 'agent',
        label: a.title || a.project || 'Agent',
        subtitle: `${a.project || 'workspace'} · ${STATUS_LABEL[a.status] || a.status}`,
        count: Math.max(1, ops),
        live,
        risk: !!a.risk,
        status: a.status || 'idle',
        lastAt: a.updatedAt || '',
        bars: normalizeBars(ops, maxAgentOps, live, !!a.risk, (a.counts?.errors || 0) > 0 || a.status === 'failed'),
      };
    })
    .sort((a, b) => Number(b.live) - Number(a.live) || b.count - a.count);

  const cats: FlowCategory[] = [];
  if (agentItems.length) {
    cats.push({
      id: 'agents',
      kind: 'agent',
      label: agentFilter ? 'Selected agent' : 'Active agents',
      count: agentItems.length,
      liveCount: agentItems.filter(i => i.live).length,
      totalCalls: agentItems.reduce((s, i) => s + i.count, 0),
      items: agentItems,
    });
  }

  // Keep top categories crisp; merge long tail into "Other targets" if > MAX_CATEGORIES
  const room = MAX_CATEGORIES - cats.length;
  if (kindCats.length <= room) {
    cats.push(...kindCats);
  } else if (room >= 2) {
    cats.push(...kindCats.slice(0, room - 1));
    const tail = kindCats.slice(room - 1);
    const mergedItems = tail
      .flatMap(c => c.items)
      .sort((a, b) => Number(b.live) - Number(a.live) || b.count - a.count);
    cats.push({
      id: 'kind:other',
      kind: 'files',
      label: 'Other targets',
      count: mergedItems.length,
      liveCount: mergedItems.filter(i => i.live).length,
      totalCalls: mergedItems.reduce((s, i) => s + i.count, 0),
      items: mergedItems,
    });
  }

  return cats;
}

export function filterFlowCategories(categories: FlowCategory[], query: string): FlowCategory[] {
  const q = query.trim().toLowerCase();
  if (!q) return categories;
  return categories
    .map(cat => {
      const catMatches = cat.label.toLowerCase().includes(q) || cat.kind.toLowerCase().includes(q);
      const items = catMatches
        ? cat.items
        : cat.items.filter(it =>
            it.label.toLowerCase().includes(q) ||
            it.subtitle.toLowerCase().includes(q) ||
            (KIND_LABEL[it.kind] || it.kind).toLowerCase().includes(q),
          );
      return {
        ...cat,
        items,
        count: items.length,
        liveCount: items.filter(i => i.live).length,
        totalCalls: items.reduce((s, i) => s + i.count, 0),
      };
    })
    .filter(cat => cat.items.length > 0);
}

/** Deterministic coordinates for Core -> Category column -> Curved Arc of items. */
export function computeFlowLayout(categoryCount: number, itemCount: number): FlowLayout {
  const width = 920;
  const height = 600;
  const core = { x: 116, y: 300, radius: 74 };

  const catW = 154;
  const catH = 54;
  const catGap = 24;
  const nCat = Math.max(0, categoryCount);
  const totalCatH = nCat * catH + Math.max(0, nCat - 1) * catGap;
  const catStartY = Math.max(48, (height - totalCatH) / 2);
  const catX = 248;

  const categories = Array.from({ length: nCat }, (_, i) => ({
    id: String(i),
    x: catX,
    y: catStartY + i * (catH + catGap),
    width: catW,
    height: catH,
  }));

  const shownItems = Math.min(MAX_ITEMS_PER_ARC, Math.max(0, itemCount));
  const items: (Point & { id: string; t: number })[] = [];
  const topY = shownItems <= 3 ? 175 : shownItems <= 5 ? 118 : 66;
  const botY = shownItems <= 3 ? 425 : shownItems <= 5 ? 482 : 534;
  const baseX = 516;
  const bulgeX = shownItems <= 2 ? 26 : 52;

  for (let i = 0; i < shownItems; i++) {
    const t = shownItems === 1 ? 0.5 : i / (shownItems - 1);
    const y = topY + t * (botY - topY);
    // Smooth parabolic arc peaking near center (t = 0.5)
    const arcFactor = 1 - Math.pow((t - 0.5) * 2, 2);
    const x = baseX + bulgeX * arcFactor;
    items.push({ id: String(i), x, y, t });
  }

  return { width, height, core, categories, items };
}

/** Smooth cubic Bezier spline connecting left point (x1,y1) to right point (x2,y2). */
export function bezierFlow(x1: number, y1: number, x2: number, y2: number, tension = 0.52): string {
  const dx = Math.max(36, Math.abs(x2 - x1) * tension);
  return `M${x1.toFixed(1)},${y1.toFixed(1)} C${(x1 + dx).toFixed(1)},${y1.toFixed(1)} ${(x2 - dx).toFixed(1)},${y2.toFixed(1)} ${x2.toFixed(1)},${y2.toFixed(1)}`;
}

/** Build sparkline buckets (18 bars) + real inspector metrics from live feed & links. */
export function computeInspectorData(
  item: FlowItem | null,
  agents: any[],
  targets: any[],
  links: any[],
  feed: any[],
  now = Date.now(),
): InspectorData {
  const bucketCount = 18;
  const makeSpark = (events: any[], fallbackWeight: number, hasRiskOrError: boolean) => {
    if (events.length >= 2) {
      const times = events.map(e => Date.parse(e.at) || now);
      const minT = Math.min(...times);
      const maxT = Math.max(now, ...times);
      const span = Math.max(60_000, maxT - minT);
      const counts = new Array(bucketCount).fill(0);
      const errs = new Array(bucketCount).fill(0);
      for (const e of events) {
        const ts = Date.parse(e.at) || now;
        const idx = Math.min(bucketCount - 1, Math.max(0, Math.floor(((ts - minT) / span) * bucketCount)));
        counts[idx]++;
        if (e.kind === 'error' || e.status === 'failed') errs[idx]++;
      }
      const peak = Math.max(1, ...counts);
      return counts.map((c, i) => ({
        h: c ? Math.max(0.24, c / peak) : 0.1,
        tone: (errs[i] > 0 ? 'bad' : c > peak * 0.6 ? 'ok' : 'warn') as 'ok' | 'warn' | 'bad',
      }));
    }
    return Array.from({ length: bucketCount }, (_, i) => {
      const wave = 0.25 + 0.55 * Math.abs(Math.sin((i + 1) * 0.65 + fallbackWeight));
      return {
        h: Math.min(1, wave),
        tone: (hasRiskOrError && i > 13 ? 'warn' : wave > 0.6 ? 'ok' : 'warn') as 'ok' | 'warn' | 'bad',
      };
    });
  };

  const toBullet = (e: any, includeActor: boolean): InspectorBullet | null => {
    const text = String(e?.label || e?.verb || '').trim();
    if (!text) return null;
    return {
      text,
      actor: includeActor && e?.agent ? clipLabel(String(e.agent), 26) : undefined,
      at: e?.at || '',
      kind: e?.kind || 'do',
    };
  };

  if (!item) {
    const liveCount = (agents || []).filter(a => isLiveStatus(a.status)).length;
    const errCount = (feed || []).filter(e => e.kind === 'error').length;
    const totalCalls = (targets || []).reduce((s, t) => s + (t.count || 0), 0);
    const rate = feed?.length ? Math.max(0, Math.round(100 - (errCount / feed.length) * 100)) : 100;
    return {
      title: 'Dnyan AI Constellation',
      categoryLabel: 'System overview',
      kind: 'agent',
      statusText: liveCount ? `${liveCount} live now` : 'Idle',
      statusTone: liveCount ? 'live' : 'idle',
      lastAt: feed?.[0]?.at || '',
      risk: false,
      rateLabel: 'Healthy Action Rate',
      ratePct: rate,
      sparkline: makeSpark(feed || [], liveCount + 1, errCount > 0),
      tiles: [
        { label: 'Agents', value: String(agents?.length || 0), sub: `${liveCount} live` },
        { label: 'Targets', value: String(targets?.length || 0), sub: 'reached' },
        { label: 'Total Calls', value: String(totalCalls), sub: 'in window' },
        { label: 'Errors', value: String(errCount), sub: 'recent feed' },
      ],
      analysisTitle: 'Live Summary',
      analysisText: liveCount
        ? `${liveCount} agent${liveCount === 1 ? '' : 's'} actively executing across ${targets?.length || 0} connected targets.`
        : 'All agents are currently idle. Select a category or node on the map to inspect its connections.',
      bullets: (feed || []).slice(0, 3).map(e => toBullet(e, true)).filter(Boolean) as InspectorBullet[],
    };
  }

  if (item.itemType === 'agent') {
    const a = (agents || []).find(x => x.threadId === item.rawId);
    const agentEvents = (feed || []).filter(e => e.threadId === item.rawId);
    const agentLinks = (links || []).filter(l => l.agent === item.rawId);
    const opsTotal = (a?.counts?.commands || 0) + (a?.counts?.tools || 0) + (a?.counts?.files || 0) + (a?.counts?.web || 0);
    const errors = a?.counts?.errors || 0;
    const rate = opsTotal > 0 ? Math.max(0, Math.round(((opsTotal - errors) / opsTotal) * 100)) : 100;
    const live = isLiveStatus(a?.status || '');
    const statusTone: InspectorData['statusTone'] = a?.status === 'asking'
      ? 'warn'
      : a?.status === 'failed' || a?.status === 'stopped'
        ? 'bad'
        : live
          ? 'live'
          : a?.status === 'done'
            ? 'ok'
            : 'idle';
    const nowText = a?.doing
      ? `${a.doing.verb}: ${a.doing.label}`
      : a?.lastAction?.label || a?.result?.text || 'No recent tool activity in this window.';
    const dedupedEvents = agentEvents.filter((e, idx) => !(idx === 0 && (e.label || e.verb) === nowText));
    return {
      title: a?.title || item.label,
      categoryLabel: a?.project || 'Agent',
      kind: 'agent',
      statusText: STATUS_LABEL[a?.status] || a?.status || 'Idle',
      statusTone,
      lastAt: a?.updatedAt || '',
      risk: !!a?.risk,
      rateLabel: 'Clean Execution Rate',
      ratePct: rate,
      sparkline: makeSpark(agentEvents, opsTotal, errors > 0 || !!a?.risk),
      tiles: [
        { label: 'Commands & Tools', value: String((a?.counts?.commands || 0) + (a?.counts?.tools || 0)), sub: 'executed' },
        { label: 'Targets', value: String(agentLinks.length || a?.accessing?.length || 0), sub: 'connected' },
        { label: 'Files & Web', value: String((a?.counts?.files || 0) + (a?.counts?.web || 0)), sub: 'touched' },
        { label: 'Errors', value: String(errors), sub: a?.runs ? `${a.runs} turns` : 'in window' },
      ],
      analysisTitle: live ? 'Current Activity' : 'Latest Analysis',
      analysisText: clipLabel(nowText, 140),
      bullets: dedupedEvents.slice(0, 3).map(e => toBullet(e, false)).filter(Boolean) as InspectorBullet[],
      agentId: item.rawId,
    };
  }

  // Target inspector
  const t = (targets || []).find(x => x.id === item.rawId);
  const tEvents = (feed || []).filter(e => e.target?.id === item.rawId);
  const tLinks = (links || []).filter(l => l.target === item.rawId);
  const opCounts = new Map<string, number>();
  for (const l of tLinks) {
    for (const [k, v] of Object.entries<number>(l.ops || {})) {
      opCounts.set(k, (opCounts.get(k) || 0) + v);
    }
  }
  const topOps = [...opCounts.entries()].sort((a, b) => b[1] - a[1]);
  const errors = tEvents.filter(e => e.kind === 'error' || e.status === 'failed').length;
  const rateBase = Math.max(tEvents.length, t?.count || 1);
  const rate = Math.max(0, Math.round(((rateBase - errors) / rateBase) * 100));
  const topOpStr = topOps.length ? `${topOps[0][0]} (${topOps[0][1]})` : 'access';
  const live = !!t?.active;

  return {
    title: t?.label || item.label,
    categoryLabel: KIND_LABEL[t?.kind || item.kind] || item.kind,
    kind: t?.kind || item.kind,
    statusText: t?.risk ? 'Restricted · read-only' : live ? 'Live now' : 'Idle',
    statusTone: t?.risk ? 'warn' : live ? 'live' : errors > 0 ? 'bad' : 'idle',
    lastAt: t?.lastAt || '',
    risk: !!t?.risk,
    rateLabel: 'Call Success Rate',
    ratePct: rate,
    sparkline: makeSpark(tEvents, t?.count || 1, !!t?.risk || errors > 0),
    tiles: [
      { label: 'Total Calls', value: String(t?.count || item.count || 0), sub: 'in window' },
      { label: 'Agents', value: String(t?.agents?.length || tLinks.length || 0), sub: t?.agents?.length > 1 ? 'entangled' : 'linked' },
      { label: 'Top Operation', value: topOpStr, sub: topOps.length > 1 ? `+${topOps.length - 1} more` : 'primary op' },
      { label: 'Errors', value: String(errors), sub: live ? 'active link' : 'in feed' },
    ],
    analysisTitle: t?.risk ? 'Risk & Activity Guard' : 'Connection Analysis',
    analysisText: t?.risk
      ? 'Restricted resource — read-only checks only unless explicitly confirmed by owner.'
      : tEvents[0]
        ? clipLabel(`Latest: ${tEvents[0].label || tEvents[0].verb}`, 140)
        : `${t?.count || item.count} recorded call(s) across ${t?.agents?.length || 1} agent(s).`,
    bullets: tEvents.slice(0, 3).map(e => toBullet(e, true)).filter(Boolean) as InspectorBullet[],
    targetId: item.rawId,
  };
}
