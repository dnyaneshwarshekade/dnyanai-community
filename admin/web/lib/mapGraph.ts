import { isRiskTarget } from './insights';
import { isLiveStatus } from './flowMap';

export type Graph = { agents: any[]; targets: any[]; links: any[]; agentLinks: any[]; feed: any[] };
export type MapOptions = {
  cluster: boolean;
  paused: boolean;
  locked: boolean;
  effects: boolean;
  heat: boolean;
  trails: boolean;
  labels: 'Auto' | 'Sparse' | 'Detailed';
  quality: 'Adaptive' | 'Low' | 'High';
};
export const defaults: MapOptions = {
  cluster: false,
  paused: false,
  locked: false,
  effects: true,
  heat: false,
  trails: false,
  labels: 'Auto',
  quality: 'Adaptive',
};

// Replay has sparse activity events, not a complete run-state log.
export function replayGraph(replay: any, cursor: number, snapshot: Graph) {
  const span = Math.max(90000, (replay.to - replay.from) / 48);
  const agents = new Map<string, any>(),
    targets = new Map<string, any>(),
    links = new Map<string, any>();
  const feed = [];
  let inSpan = 0;
  const nodes = new Map<string, any>((replay.nodes || snapshot.agents).map((a) => [a.threadId, a]));
  const resources = new Map<string, any>(snapshot.targets.map((t) => [t.id, t]));
  for (const e of replay.events) {
    if (e.at > cursor) break;
    const node = nodes.get(e.a);
    if (!node) continue;
    const at = new Date(e.at).toISOString(),
      active = e.at > cursor - span;
    if (active) inSpan++;
    const { threadId, title, project, parentThreadId, relationship } = node;
    const a = agents.get(e.a) || {
      threadId,
      title,
      project,
      parentThreadId,
      relationship,
      helper: !!node.helper,
      counts: { tools: 0, errors: 0 },
      asking: [],
      accessing: [],
      strip: [],
    };
    const failed = e.k === 'error' || e.status === 'failed';
    a.status = failed
      ? 'failed'
      : e.k === 'result'
        ? 'done'
        : e.k === 'ask'
          ? 'asking'
          : active
            ? 'working'
            : 'idle';
    a.alert = failed ? 'failed' : e.k === 'ask' ? 'asking' : null;
    a.updatedAt = at;
    if (failed) a.counts.errors++;
    agents.set(e.a, a);
    const resource = e.target || resources.get(e.t);
    const target = resource && { id: e.t, kind: resource.kind, label: resource.label };
    a.lastAction = { at, target, label: target?.label || e.k, verb: e.verb || e.k };
    feed.push({ id:feed.length, ...a.lastAction, threadId, agent: title, kind: e.k, status: e.status });
    if (!target) continue;
    a.counts.tools++;
    if (isRiskTarget(target)) a.risk = true;
    const t = targets.get(e.t) || { ...target, risk: isRiskTarget(target), count: 0, agents: [] };
    t.count++;
    t.lastAt = at;
    t.active = active;
    if (!t.agents.includes(e.a)) t.agents.push(e.a);
    targets.set(e.t, t);
    const key = JSON.stringify([e.a, e.t]);
    const l = links.get(key) || { agent: e.a, target: e.t, count: 0, ops: {} };
    l.count++;
    l.active = active;
    l.lastAt = at;
    if (e.op) l.ops[e.op] = (l.ops[e.op] || 0) + 1;
    links.set(key, l);
  }
  for (const l of links.values()) agents.get(l.agent).accessing.push({ ...targets.get(l.target), ...l });
  const list = [...agents.values()];
  const agentLinks = list
    .filter((a) => agents.has(a.parentThreadId))
    .map((a) => ({ from: a.parentThreadId, to: a.threadId, rel: a.relationship || 'child' }));
  return {
    agents: list,
    targets: [...targets.values()],
    links: [...links.values()],
    agentLinks,
    feed: feed.reverse(),
    span,
    inSpan,
  };
}

export function filterGraph(g: Graph, filter: string, project: string, root: string, direction: string): Graph {
  if (!filter && !project && !direction) return g;
  const ids = new Set(
    g.agents
      .filter(
        (a) =>
          (!project || project === a.project) &&
          (!filter ||
            (filter === 'active'
              ? isLiveStatus(a.status)
              : a.status === 'failed' || a.alert === 'failed' || a.counts?.errors)),
      )
      .map((a) => a.threadId),
  );
  let links = g.links.filter((l) => ids.has(l.agent) && (filter !== 'active' || l.active));
  let agentLinks = g.agentLinks.filter((l) => ids.has(l.from) && ids.has(l.to));
  if (direction && root) {
    const edges = [
      ...agentLinks.map((l) => ['a:' + l.from, 'a:' + l.to]),
      ...links.map((l) => ['a:' + l.agent, 't:' + l.target]),
    ];
    const seen = new Set([root]);
    for (const reverse of [false, true]) {
      if (direction !== 'both' && direction !== (reverse ? 'up' : 'down')) continue;
      const queue = new Set([root]);
      for (const id of queue)
        for (const edge of edges) {
          const [from,to]=edge;
          if ((reverse?to:from) === id) queue.add(reverse?from:to);
        }
      queue.forEach((k) => seen.add(k));
    }
    for (const id of ids) if (!seen.has('a:' + id)) ids.delete(id);
    links = links.filter((l) => ids.has(l.agent) && seen.has('t:' + l.target));
    agentLinks = agentLinks.filter((l) => ids.has(l.from) && ids.has(l.to));
  }
  const targets = g.targets.flatMap((t) => {
    const ls = links.filter((l) => l.target === t.id);
    return ls.length
      ? [
          {
            ...t,
            agents: ls.map((l) => l.agent),
            count: ls.reduce((n, l) => n + l.count, 0),
            active: ls.some((l) => l.active),
            lastAt: ls
              .map((l) => l.lastAt)
              .sort()
              .pop(),
          },
        ]
      : [];
  });
  return {
    agents: g.agents.filter((a) => ids.has(a.threadId)),
    targets,
    links,
    agentLinks,
    feed: g.feed.filter((e) => ids.has(e.threadId)),
  };
}

export function connections(g: Graph) {
  const names = new Map([
    ...g.agents.map((a) => ['a:' + a.threadId, a.title] as const),
    ...g.targets.map((t) => ['t:' + t.id, t.label] as const),
  ]);
  return [
    ...g.agentLinks.map((l) => ({
      from: 'a:' + l.from,
      to: 'a:' + l.to,
      count: 1,
      lastAt: '',
      rel: l.rel || 'Delegated',
    })),
    ...g.links.map((l) => ({
      from: 'a:' + l.agent,
      to: 't:' + l.target,
      count: l.count,
      lastAt: l.lastAt,
      rel: l.active ? 'Active' : 'Used',
    })),
  ].map((l) => ({ ...l, id: JSON.stringify([l.from, l.to]), label: names.get(l.from) + ' → ' + names.get(l.to) }));
}

// Collapse quiet agents only. Failures, alerts and the active selection stay individually accessible.
export function clusterProjects(g: Graph, selected: string): Graph {
  const groups = new Map<string, any[]>();
  for (const a of g.agents) {
    if (!a.project || a.threadId === selected || a.alert || !['idle', 'done', 'stopped'].includes(a.status))
      continue;
    if (!groups.has(a.project)) groups.set(a.project, []);
    groups.get(a.project).push(a);
  }
  const members = new Map<string, string>(),
    clusters = [];
  for (const [project, list] of groups)
    if (list.length > 1) {
      const threadId = 'project:' + project;
      list.forEach((a) => members.set(a.threadId, threadId));
      clusters.push({
        threadId,
        title: project + ' × ' + list.length,
        project,
        status: 'idle',
        risk: list.some((a) => a.risk),
        cluster: true,
      });
    }
  if (!members.size) return g;
  const id = (key: string) => members.get(key) || key;
  const links = new Map<string, any>();
  for (const l of g.links) {
    const agent = id(l.agent),
      key = JSON.stringify([agent, l.target]);
    const old = links.get(key);
    links.set(
      key,
      old
        ? {
            ...old,
            count: old.count + l.count,
            active: old.active || l.active,
            lastAt: old.lastAt > l.lastAt ? old.lastAt : l.lastAt,
          }
        : { ...l, agent },
    );
  }
  const agentLinks = new Map<string, any>();
  for (const l of g.agentLinks) {
    const from = id(l.from),
      to = id(l.to);
    if (from !== to) agentLinks.set(JSON.stringify([from, to]), { ...l, from, to });
  }
  return {
    ...g,
    agents: [...g.agents.filter((a) => !members.has(a.threadId)), ...clusters],
    links: [...links.values()],
    agentLinks: [...agentLinks.values()],
    targets: g.targets.map((t) => ({ ...t, agents: [...new Set(t.agents.map(id))] })),
  };
}
