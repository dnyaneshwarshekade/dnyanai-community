// Derived signals for the Agents page and maps: restricted targets, agent alerts, quota summary.

/** Restricted targets (AWS profiles, hosts, groups). Read-only accounts: highlight them. */
export const RISK_RE = /bank|sensitive|restricted/i;
export const isRiskTarget = (t: { id?: string; label?: string }) => RISK_RE.test(`${t.id || ''} ${t.label || ''}`);

export type Alert = 'asking' | 'failed' | 'stuck' | null;
export const STUCK_MS = 10 * 60_000;
const LIVE = new Set(['working', 'thinking', 'asking']);
const ts = (s?: string | null) => (s ? Date.parse(s) || 0 : 0);

/** asking (waiting on you) > failed > stuck (live, nothing new for 10 min). */
export function agentAlert(a: any, now = Date.now()): Alert {
  if (a.asking?.length) return 'asking';
  if (a.status === 'failed') return 'failed';
  if (LIVE.has(a.status)) {
    const last = Math.max(ts(a.lastAction?.at), ts(a.doing?.since), ts(a.updatedAt));
    if (last && now - last > STUCK_MS) return 'stuck';
  }
  return null;
}
export const idleFor = (a: any, now = Date.now()) => Math.round((now - Math.max(ts(a.lastAction?.at), ts(a.doing?.since), ts(a.updatedAt))) / 60_000);

/** Adds `risk` to targets and `risk` + `alert` to agents. Returns a new snapshot object. */
export function decorate(snap: any) {
  if (!snap?.agents) return snap;
  const now = Date.now();
  const targets = snap.targets.map((t: any) => ({ ...t, risk: isRiskTarget(t) }));
  const riskIds = new Set(targets.filter((t: any) => t.risk).map((t: any) => t.id));
  const agents = snap.agents.map((a: any) => ({
    ...a, alert: agentAlert(a, now),
    risk: (a.accessing || []).some((t: any) => riskIds.has(t.id) || isRiskTarget(t)),
    accessing: (a.accessing || []).map((t: any) => ({ ...t, risk: riskIds.has(t.id) || isRiskTarget(t) })),
  }));
  const stats = { ...snap.stats, stuck: agents.filter((a: any) => a.alert === 'stuck').length, risky: agents.filter((a: any) => a.risk).length };
  return { ...snap, agents, targets, stats };
}

/** Lowest remaining quota across providers that answered (Claude windows, Antigravity pools). */
export function quotaSummary(q: any): { pct: number; label: string; tone: 'ok' | 'warn' | 'bad' } | null {
  if (!q?.providers) return null;
  let best: { pct: number; label: string } | null = null;
  const parts: string[] = [];
  for (const [k, v] of Object.entries<any>(q.providers)) {
    const used = Math.max(0, ...(v.windows || []).map((w: any) => w.usedPct ?? 0));
    const left = Math.max(0, Math.round(100 - used));
    parts.push(`${k} ${left}% left`);
    if (v.ok === false && !v.windows?.length) continue;
    if (!best || left < best.pct) best = { pct: left, label: k };
  }
  if (!best) return null;
  return { pct: best.pct, label: parts.join(' · '), tone: best.pct < 15 ? 'bad' : best.pct < 40 ? 'warn' : 'ok' };
}
