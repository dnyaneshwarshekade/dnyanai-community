'use client';
// AI Agent Lanes (21st.dev kokonut-ai-agent-lanes pattern):
// Groups a lead agent with its delegated sub-agents into parallel execution lanes
// showing live tool calls, targets, timers, and activity strips side by side.
import { GitBranch, ListTree } from 'lucide-react';
import { cx } from '@/lib/format';
import { KIND_LABEL, STATUS_LABEL, isLive } from './QuantumMap';
import { Body, Panel, Pill, Since } from './ui';

type Agent = any;

export default function AgentLanes({ agents, agentLinks, selected, onSelect, onTimeline }: {
  agents: Agent[];
  agentLinks: { from: string; to: string }[];
  selected: string | null;
  onSelect: (id: string) => void;
  onTimeline: (a: Agent) => void;
}) {
  if (!agentLinks.length) return null;
  const byId = new Map(agents.map(a => [a.threadId, a]));
  const childrenOf = new Map<string, Agent[]>();
  for (const l of agentLinks) {
    const child = byId.get(l.to);
    if (!child || !byId.has(l.from)) continue;
    const arr = childrenOf.get(l.from) || [];
    arr.push(child);
    childrenOf.set(l.from, arr);
  }
  const leads = [...childrenOf.entries()]
    .map(([id, kids]) => ({ lead: byId.get(id)!, kids }))
    .filter(g => g.lead && g.kids.length);

  if (!leads.length) return null;

  return (
    <Panel title={<h2 className="qtitle"><GitBranch size={18} /> Agent delegation lanes</h2>}
      right={<span className="muted small">{leads.length} lead{leads.length === 1 ? '' : 's'} · {leads.reduce((n, g) => n + g.kids.length, 0)} sub-agent lane{leads.reduce((n, g) => n + g.kids.length, 0) === 1 ? '' : 's'}</span>}>
      <Body>
        <div className="lanes-grid">
          {leads.map(({ lead, kids }) => {
            const leadLive = isLive(lead.status);
            return (
              <div key={lead.threadId} className="lane-group">
                <div className="lane-lead" onClick={() => onSelect(lead.threadId)}>
                  <div className="lane-title">
                    <span className={cx('orb', 's-' + lead.status)} aria-hidden />
                    <span className="txt" title={lead.title}>{lead.title}</span>
                    <Pill tone={leadLive ? 'info' : lead.status === 'done' ? 'ok' : lead.status === 'failed' ? 'bad' : ''}>
                      {STATUS_LABEL[lead.status] || lead.status}
                    </Pill>
                  </div>
                  <div className="btn-row">
                    <span className="muted small">{lead.project} · {kids.length} lane{kids.length === 1 ? '' : 's'}</span>
                    <button type="button" className="btn ghost small" onClick={e => { e.stopPropagation(); onTimeline(lead); }}>
                      <ListTree size={13} /> Trace
                    </button>
                  </div>
                </div>
                <div className="lane-children">
                  {kids.map(k => {
                    const live = isLive(k.status);
                    const nowText = k.asking?.length
                      ? (k.asking[0].questions?.[0]?.question || k.asking[0].label)
                      : k.doing ? `${k.doing.verb}: ${k.doing.label}`
                        : k.lastAction?.label || k.result?.text || 'No recent tool calls';
                    return (
                      <div key={k.threadId}
                        className={cx('lane', 's-' + k.status, selected === k.threadId && 'sel', live && 'ai-shine')}
                        onClick={() => onSelect(k.threadId)}>
                        <div className="lane-head">
                          <div className="lane-title">
                            <span className={cx('orb', 's-' + k.status)} aria-hidden />
                            <span className="txt" title={k.title}>{k.title}</span>
                          </div>
                          {live && k.doing?.since ? <Since t={k.doing.since} /> : <span className="muted small">{STATUS_LABEL[k.status] || k.status}</span>}
                        </div>
                        <div className="small clamp" title={nowText}>{nowText}</div>
                        {(k.accessing?.length > 0) && (
                          <div className="chips">
                            {k.accessing.slice(0, 3).map((t: any) => (
                              <span key={t.id} className={cx('tchip', 'k-' + t.kind)} title={`${t.label} · ${KIND_LABEL[t.kind] || t.kind}`}>
                                <span className="tdot" />{t.label}
                              </span>
                            ))}
                          </div>
                        )}
                        {k.strip?.length > 0 && (
                          <div className="strip" aria-hidden>
                            {k.strip.slice(0, 16).map((s: any, i: number) => (
                              <span key={i} className={cx('tick', 'ev-' + s.kind, s.tk && 'k-' + s.tk, s.open && 'open')} title={s.label} />
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </Body>
    </Panel>
  );
}
