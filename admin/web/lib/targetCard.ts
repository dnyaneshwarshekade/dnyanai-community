// Pure helpers for the Quantum / Flow target card. The backend adds Team Office
// history (teams, outcome, duration, exit code) to each action; these turn it into text.

export type TargetRange = 'window' | '7d' | '30d';
export const TARGET_RANGES: [TargetRange, string][] = [['window', 'Window'], ['7d', '7 days'], ['30d', '30 days']];

export type Outcome = 'ok' | 'warn' | 'bad' | 'open';
export type TeamRef = { id: string; name: string; count?: number };
export type TargetSummary = {
  uses: number; failures: number; warnings: number; agents: number;
  teams: TeamRef[]; firstAt: number | null; lastAt: number | null;
};

const OUTCOMES: Record<Outcome, string> = { ok: 'Completed', warn: 'Completed with a non-zero exit code', bad: 'Failed', open: 'Still running' };

export function outcomeLabel(outcome?: string | null, exitCode?: number | null): string {
  if (!outcome || !(outcome in OUTCOMES)) return '';
  const base = OUTCOMES[outcome as Outcome];
  return typeof exitCode === 'number' && outcome !== 'open' ? `${base} (exit ${exitCode})` : base;
}

export function formatDuration(ms?: number | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s < 10 ? s.toFixed(1).replace(/\.0$/, '') : Math.round(s)}s`;
  const m = Math.floor(s / 60), rs = Math.round(s % 60);
  if (m < 60) return rs ? `${m}m ${rs}s` : `${m}m`;
  const h = Math.floor(m / 60), rm = m % 60;
  return rm ? `${h}h ${rm}m` : `${h}h`;
}

const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;

/** Meta-line parts: uses, agents and, when present, failures and warnings. */
export function summaryParts(s: TargetSummary | null | undefined): string[] {
  if (!s) return [];
  const parts = [plural(s.uses, 'use'), plural(s.agents, 'agent')];
  if (s.failures) parts.push(plural(s.failures, 'failure'));
  if (s.warnings) parts.push(plural(s.warnings, 'warning'));
  return parts;
}

/** One line for a row tooltip: label, outcome, duration and teams. */
export function rowTitle(e: { label?: string; verb?: string; outcome?: string | null; exitCode?: number | null; durationMs?: number | null; teams?: TeamRef[] }): string {
  return [e.label || e.verb || '', outcomeLabel(e.outcome, e.exitCode), formatDuration(e.durationMs), (e.teams || []).map(t => t.name).join(', ')]
    .filter(Boolean).join(' · ');
}

/** Stable key for an action row: unresolved history rows have no item id, so fall back to the record. */
export function rowKey(e: { id?: string | null; threadId?: string; record?: string }, i: number): string {
  return `${e.threadId || ''}:${e.id || e.record || i}`;
}

/** Who used the target in this range, from the listed actions (newest first). */
export function usersFrom(events: { threadId?: string; agent?: string; at?: string; open?: boolean }[]): { threadId: string; title: string; count: number; lastAt: string; open: boolean }[] {
  const by = new Map<string, { threadId: string; title: string; count: number; lastAt: string; open: boolean }>();
  for (const e of events) {
    if (!e.threadId) continue;
    const u = by.get(e.threadId) || { threadId: e.threadId, title: e.agent || 'Agent', count: 0, lastAt: e.at || '', open: false };
    u.count++;
    if ((e.at || '') > u.lastAt) u.lastAt = e.at || '';
    u.open = u.open || !!e.open;
    by.set(e.threadId, u);
  }
  return [...by.values()].sort((a, b) => (b.lastAt > a.lastAt ? 1 : b.lastAt < a.lastAt ? -1 : 0));
}
