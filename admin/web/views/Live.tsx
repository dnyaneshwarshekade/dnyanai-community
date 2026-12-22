'use client';
import { threadHref } from '@/lib/thread';
import { useCallback, useEffect, useState } from 'react';
import { Coffee, Copy, ExternalLink, FileText, Sunrise, TriangleAlert } from 'lucide-react';
import { api } from '@/lib/api';
import { ago, chatName, cx, fmtTime } from '@/lib/format';
import { useAdmin } from '@/components/admin';
import { Body, Btn, Empty, LogView, Panel, Pill, Since, usePoll, useUi } from '@/components/ui';
import ServerMonitor from '@/components/ServerMonitor';

function RunCard({ r, b }: { r: any; b: any }) {
  const { confirm, act, modal, toast } = useUi();
  const { loadState } = useAdmin();
  const isDirect = !!r.direct;
  return (
    <div className={cx('run', r.waitingForAnswer && 'waiting')}>
      <div className="run-head">
        <strong>{isDirect ? r.title || 'T3 session' : chatName(r.chat, b)}</strong>
        <span className="live-time">{r.stopped ? 'Stopping' : r.waitingForAnswer ? 'Waiting for answer' : 'Running'} <Since t={r.since} /></span>
      </div>
      <div className="run-meta">
        {[isDirect ? 'T3 session' : 'T3', r.provider, r.model, r.project, !isDirect && r.who,
          r.mode !== 'run' && r.mode].filter(Boolean).join(' · ')}
      </div>
      {r.stage && <div className="run-meta">{r.stage} · {r.lastProgress ? 'Last update '+ago(r.lastProgress) : 'Starting'}{r.retries ? ' · Launch retries '+r.retries : ''}</div>}
      {r.routeReason && <div className="run-meta">{r.routeReason}</div>}
      {r.attempts?.length>1 && <div className="run-meta">Attempts · {r.attempts.join(' → ')}</div>}
      <div className="run-task">{r.task || '(no text)'}</div>
      {r.doing && (
        <div className={cx('now-row', 'ev-' + (r.doing.kind || 'do'))}>
          <span className="now-spin" aria-hidden />
          <div className="now-text"><span className="now-verb">{r.doing.verb}</span> <span className="clamp">{r.doing.label}</span></div>
          {r.doing.target && <span className={cx('tchip', 'k-' + r.doing.target.kind)}><span className="tdot" />{r.doing.target.label}</span>}
        </div>
      )}
        <div className="btn-row">
          {r.threadId && (
            <button type="button" className="btn ghost small" title="Copy thread id" onClick={() => { navigator.clipboard?.writeText(r.threadId); toast('Thread id copied'); }}>
              <Copy size={13} /> {r.threadId.replace(/^mcp:/, '').slice(0, 8)}
            </button>
          )}
          {r.link && (
            <a className="btn ghost small" href={threadHref(r.link)} target="_blank" rel="noopener noreferrer" title="View thread in DnyanAI">
              <ExternalLink size={13} /> View thread
            </a>
          )}
          {r.prompt && <button type="button" className="btn small" onClick={() => modal('Full prompt sent to T3', <pre>{r.prompt}</pre>)}>Full prompt</button>}
          {!isDirect && r.chat && (
            <Btn className="danger small" onClick={async () => {
              if (!(await confirm('Stop this work?', `Request cancellation for "${chatName(r.chat, b)}". Check T3 if the bridge cannot confirm the stop.`, 'Stop', true))) return;
              await act(() => api('/api/stop', { method: 'POST', body: { chat: r.chat } }), 'Stop requested');
              loadState().catch(() => {});
            }}>Stop</Btn>
          )}
        </div>
    </div>
  );
}

export default function Live() {
  const { state, loadState, auto, go } = useAdmin();
  const { modal, toast } = useUi();
  const [digest, setDigest] = useState<any>(null);
  const [showDigest, setShowDigest] = useState(false);
  const loadDigest = useCallback(async () => {
    try { setDigest(await api('/api/digest?hours=24')); } catch {}
  }, []);
  useEffect(() => { loadState().catch(() => {}); loadDigest(); }, [loadState, loadDigest]);
  usePoll(loadState, 3000, auto);
  usePoll(loadDigest, 30_000, auto);

  if (!state) return <Empty>Loading…</Empty>;
  const b = state.bridge;
  if (b.error) return <Panel><Empty icon={<TriangleAlert size={26} />}>Bridge unreachable: {b.error}</Empty></Panel>;

  const bridgeRuns = [
    ...(b.pending || []).map((x: any) => ({ ...x, kind: 't3' })),
  ];
  const seenTids = new Set(bridgeRuns.map((x: any) => x.threadId).filter(Boolean));
  const directT3 = (state.t3Active || [])
    .filter((x: any) => !x.threadId || !seenTids.has(x.threadId))
    .map((x: any) => ({ ...x, kind: 't3', direct: true }));
  const runs = [...bridgeRuns, ...directT3].sort((a, z) => +new Date(a.since) - +new Date(z.since));
  const t3Count = (b.pending || []).length + directT3.length;
  const queued = Object.entries(b.queuedByChat as Record<string, number>);
  const queuedTotal = queued.reduce((a, [, n]) => a + n, 0);
  const svc = Object.fromEntries((state.services || []).map((x: any) => [x.unit, x]));
  const today = b.history.filter((x: any) => Date.now() - x.at < 86400_000);
  const wa = svc['wacli-sync'];
  const waStatus = b.wacliDownSince ? 'Down' : wa?.active === 'active' ? 'Up' : wa?.active || 'Unknown';
  const lowQ = digest?.quota?.[0];
  const qTone = !lowQ ? '' : lowQ.left < 15 ? 'bad' : lowQ.left < 40 ? 'warn' : 'ok';
  const diskPct = digest?.server?.disk;
  const dTone = diskPct == null ? '' : diskPct >= 95 ? 'bad' : diskPct >= 85 ? 'warn' : 'ok';

  return (
    <div className="live-board">
      <header>
        <h1>Live activity</h1>
        <div className="live-services">
          <span className={waStatus === 'Up' ? 'live-up' : 'badc'}>WhatsApp {waStatus}
            {b.wacliDownSince ? ' since ' + fmtTime(b.wacliDownSince) : b.undelivered ? ' · ' + b.undelivered + ' undelivered' : ''}</span>
          <span title={fmtTime(b.bootedAt)}>Bridge up {ago(b.bootedAt).replace(' ago', '')}</span>
          <span>{auto ? 'Refresh every 3s' : 'Refresh paused'}</span>
        </div>
      </header>
      <div className="live-counts">
        <span><b>{runs.length}</b> Working now</span>
        <span><b>{b.active}/{b.maxConcurrent}</b> Bridge slots{b.waiting ? ' · ' + b.waiting + ' waiting' : ''}</span>
        <span><b>{queuedTotal}</b> Queued</span>
        <span className={b.questions.length ? 'live-attention' : ''}><b>{b.questions.length}</b> Questions</span>
        <span><b>{b.qa.length}</b> QA reviews</span>
      </div>
      <div className="live-columns">
        <div className="live-stack">
          <Panel className="lf-runs" title="Active runs" right={<span className="muted small">{t3Count} T3</span>}>
            <Body>
              {runs.length
                ? <div className="runs">{runs.map(r => <RunCard key={(r.kind) + (r.threadId || r.pendingKey || r.chat) + r.since} r={r} b={b} />)}</div>
                : <Empty icon={<Coffee size={26} />}>Nothing running. New &quot;dnyan …&quot; requests show up here.</Empty>}
            </Body>
          </Panel>
          {queuedTotal > 0 && (
            <Panel className="lf-aux" title="Queued">
              <Body flush><table><tbody>{queued.map(([c, n]) => <tr key={c}><td>{chatName(c, b)}</td><td>{n} request(s)</td></tr>)}</tbody></table></Body>
            </Panel>
          )}
          {b.questions.length > 0 && (
            <Panel className="lf-aux" title="Questions waiting for an answer">
              <Body>{b.questions.map((q: any, i: number) => (
                <div key={i} className="run waiting">
                  <div className="run-meta">{chatName(q.chat, b)}</div>
                  <div className="run-task">{(q.items || q.questions || []).map?.((x: any) => x.question || x.text || JSON.stringify(x)).join('\n') || JSON.stringify(q).slice(0, 400)}</div>
                </div>
              ))}</Body>
            </Panel>
          )}
          {b.qa.length > 0 && (
            <Panel className="lf-aux" title="Waiting for QA / deploy">
              <Body flush><table><tbody>{b.qa.map((q: any, i: number) => (
                <tr key={i}><td>{chatName(q.chat, b)}</td><td className="task">{q.task || ''}</td><td>{q.project || ''}</td></tr>
              ))}</tbody></table></Body>
            </Panel>
          )}
          <Panel title="Recent tasks" right={<a href="#services/history">View history →</a>}>
            <Body flush>
              {today.length ? today.slice(-4).reverse().map((r: any, i: number) => (
                <div className="live-result" key={i}>
                  <span className={r.status === 'completed' ? 'live-up' : r.status === 'failed' ? 'badc' : ''}>{r.status || 'Unknown'}</span>
                  <span className="clamp-1" title={r.task}>{r.task || r.project || chatName(r.chat, b)}</span>
                  <span className="muted">{ago(r.at)}</span>
                </div>
              )) : <Empty>No tasks in the last 24 hours.</Empty>}
            </Body>
          </Panel>
          <Panel className="lf-today"
            title={<h2 className="qtitle"><Sunrise size={16} /> Last 24 hours · {today.length} tasks</h2>}
            right={digest && (
              <div className="btn-row">
                <Pill tone="" dot={false} title={digest.send?.note}>Send off</Pill>
                <button type="button" className="btn ghost small" onClick={() => setShowDigest(s => !s)}>
                  <FileText size={13} /> {showDigest ? 'Hide preview' : 'Digest preview'}
                </button>
                <button type="button" className="btn ghost small" onClick={() => modal('Daily digest preview (24 h)', (
                  <div className="grid gap-3">
                    <p className="muted small m-0">{digest.send?.note || 'Preview only — WhatsApp delivery is off until approved.'}</p>
                    <pre className="digest-pre">{digest.text}</pre>
                    <div><button type="button" className="btn small" onClick={() => { navigator.clipboard?.writeText(digest.text); toast('Digest copied'); }}><Copy size={13} /> Copy text</button></div>
                  </div>
                ))}>Expand</button>
              </div>
            )}>
            <Body className="today-body">
              {!digest ? <span className="muted small">Loading today&apos;s summary…</span> : (
                <>
                  <div className="today-grid">
                    <div className="today-item">
                      <span className="today-k">Tasks (24h)</span>
                      <span className="today-v"><b>{digest.tasks.completed}</b> done · <span className={cx(digest.tasks.failed > 0 && 'badc')}>{digest.tasks.failed} failed</span> · {digest.tasks.plans} plans</span>
                    </div>
                    <div className="today-item">
                      <span className="today-k">Questions</span>
                      <span className="today-v"><b>{digest.questions}</b> waiting{digest.qa ? ` · ${digest.qa} QA` : ''}</span>
                    </div>
                    <div className="today-item">
                      <span className="today-k">Top projects</span>
                      <span className="today-v">{digest.projects.length ? digest.projects.slice(0, 3).map((p: any) => `${p.name} (${p.n})`).join(', ') : 'none'}</span>
                    </div>
                    <div className="today-item">
                      <span className="today-k">Quota / Disk</span>
                      <span className="today-v">
                        {lowQ ? <Pill tone={qTone} dot={false}>{lowQ.provider} {lowQ.left}%</Pill> : <span className="muted">quota –</span>}{' '}
                        {diskPct != null ? <Pill tone={dTone} dot={false}>disk {Math.round(diskPct)}%</Pill> : null}
                      </span>
                    </div>
                  </div>
                  {showDigest && (
                    <div className="digest-box">
                      <pre className="digest-pre">{digest.text}</pre>
                    </div>
                  )}
                </>
              )}
            </Body>
          </Panel>
        </div>
        <div className="live-stack">
          <ServerMonitor className="lf-server" />
          <Panel className="lf-log" title="Bridge activity" right={<a href="#services" onClick={e => { e.preventDefault(); go('services'); }}>Full logs →</a>}>
            <Body>{b.log.length ? <LogView lines={b.log} limit={60} /> : <Empty>No log lines since the last restart.</Empty>}</Body>
          </Panel>
        </div>
      </div>
    </div>
  );
}
