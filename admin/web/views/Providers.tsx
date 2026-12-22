'use client';
import { threadHref } from '@/lib/thread';
import { Fragment, useCallback, useEffect, useState, type ReactNode } from 'react';
import { ExternalLink, RefreshCw, Timer, Server, Shuffle } from 'lucide-react';
import { api } from '@/lib/api';
import { ago, cx, fmtTime } from '@/lib/format';
import { useAdmin } from '@/components/admin';
import { Btn, Empty, LogView, Pill, Sparkline, trackSpotlight, usePoll, useUi } from '@/components/ui';
import { Segmented } from '@/components/Segmented';
import Execution from './Execution';
import QuotaMonitor from './QuotaMonitor';
import SmartModel from './SmartModel';
import Control from './Control';

import { ProviderMap, connections, type AccountNode, type MapFocus, type Connection } from './ProviderMap';
import { Picker, type MC, type Sel } from './ProviderPicker';
import { RouteWorkspace, modelLabel, type Route } from './ProviderRoutes';
const HOURS: [number, string][] = [
  [24, '24 h'],
  [168, '7 days'],
];
const secs = (n: number | null) => (n == null ? '–' : n >= 120 ? `${Math.round(n / 60)} min` : `${n} s`);

function Chip({
  s,
  cooled,
  dim,
  emptyLabel = 'inherits global',
}: {
  s: Sel | null;
  cooled?: boolean;
  dim?: boolean;
  emptyLabel?: string;
}) {
  if (!s) return <span className="pchip dim">{emptyLabel}</span>;
  return (
    <span
      className={cx('pchip', cooled && 'cool', dim && 'dim')}
      title={(s.options || []).join(', ') || undefined}
    >
      <b>{s.model}</b>
      <span>{s.provider}</span>
      {cooled && <Timer size={11} />}
    </span>
  );
}
const IST = (t: string | number) =>
  new Date(t).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
function fmtTok(n?: number | null) {
  if (n == null || !Number.isFinite(n)) return '–';
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(Math.round(n));
}
function until(t: string | null) {
  if (!t) return '';
  const ms = Date.parse(t) - Date.now();
  if (ms <= 0) return 'now';
  const m = Math.round(ms / 60000),
    d = Math.floor(m / 1440),
    h = Math.floor((m % 1440) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m % 60}m` : `${m}m`;
}
function SwitchEditor({ chat, catalog, onDone }: { chat: any; catalog: MC; onDone: (r: any) => void }) {
  const { act } = useUi();
  const t = chat.thread || {};
  const [target, setTarget] = useState<Sel>({
    provider: t.provider || '',
    model: t.model || '',
    options: t.options || [],
  });
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState(false);
  const go = async () => {
    setBusy(true);
    const r: any = await act(() =>
      api('/api/providers/switch', { method: 'POST', body: { threadId: chat.threadId, target } }),
    );
    setBusy(false);
    if (r) onDone(r);
  };
  return (
    <div className="routing-editor">
      <dl className="kv">
        <dt>Chat</dt>
        <dd>{chat.name}</dd>
        <dt>Thread</dt>
        <dd>{t.title || chat.threadId}</dd>
        <dt>Now</dt>
        <dd>
          <Chip s={t.provider ? t : null} />
        </dd>
      </dl>
      {review ? (
        <div className="pr-diff">
          <h4>Only this conversation will change</h4>
          <p>{modelLabel(target)}</p>
        </div>
      ) : (
        <Picker title="Switch to" value={target} onChange={setTarget} catalog={catalog} />
      )}
      <p className="muted small">
        T3 keeps the same thread and hands the conversation over to the new model on its next turn (a context
        handoff). A helper run applies the change; it takes about a minute.
        {chat.busy && (
          <strong className="warnc"> This thread is running now; the switch applies from its next turn.</strong>
        )}
      </p>
      <div className="modal-foot inline">
        <button className="btn" onClick={() => (review ? setReview(false) : onDone(null))} disabled={busy}>
          {review ? 'Back' : 'Cancel'}
        </button>
        <button
          className="btn primary"
          onClick={() => (review ? go() : setReview(true))}
          disabled={busy || !target.provider || !target.model}
        >
          {busy ? 'Switching…' : review ? 'Switch provider' : 'Review switch'}
        </button>
      </div>
    </div>
  );
}

const VIEWS: [string, string][] = [
  ['accounts', 'Accounts'],
  ['quotas', 'Quotas'],
  ['performance','Performance'],
  ['providers', 'Routing'],
  ['control', 'Chat rules'],
  ['smart', 'Usage'],
  ['activity', 'Activity'],
];
export default function Providers() {
  const [view, setView] = useState('accounts');
  useEffect(() => {
    function sync() {
      const page = location.hash.split('/')[1];
      setView(VIEWS.some(([id]) => id === page) ? page : 'accounts');
    }
    sync();
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);
  const tabs = (
    <nav className="pr-nav" aria-label="Provider settings">
      {VIEWS.map(([id, name]) => (
        <a key={id} href={'#providers/' + id} aria-current={view === id ? 'page' : undefined}>
          {name}
        </a>
      ))}
    </nav>
  );
  return (
    <div className="pv-wrap pm-page">
      <div className="pr-host" hidden={view === 'control' || view === 'smart'}>
        <Overview tabs={tabs} view={view} />
      </div>
      {view === 'control' && <Control tabs={tabs} />}
      {view === 'smart' && <SmartModel tabs={tabs} />}
    </div>
  );
}

// one line of the providers table: what state it is in, how much quota is left, how it has been doing
function status(q: any, u: any, c: any): [string, string] {
  if (!c && (!q?.ok || q.stale || !q.windows?.some((w: any) => Number.isFinite(w.usedPct))))
    return ['', q?.stale ? 'Stale quota' : 'Unknown quota'];
  const worst = Math.max(0, ...(q?.windows || []).map((w: any) => Number.isFinite(w.usedPct) ? w.usedPct : 0));
  if (c) return ['warn', c.remainingMin != null ? `Paused ${c.remainingMin} min` : 'Paused'];
  if (worst >= 99.5) return ['bad', 'Used up'];
  if (u?.active) return ['info', `${u.active} running`];
  if (worst >= 75) return ['warn', 'Running low'];
  return ['ok', 'Ready'];
}

// "Gemini 3.5 Flash Lite (gemini-2.5-flash)" -> the slug, which is the part that differs
const slug = (m: string) => /\(([^)]+)\)$/.exec(m)?.[1] || m;
const level = (left: number) => (left <= 15 ? 'bad' : left <= 40 ? 'warn' : 'ok');
const resets = (t: string) =>
  `${Date.parse(t) <= Date.now() ? 'Reset due' : 'Resets in ' + until(t)} · ${IST(t)} IST`;

/** one provider: name and state stay put, everything else about it scrolls inside the card */
function ProviderCard({
  id,
  q,
  u,
  c,
  onRetry,
  usedBy,
  node,
  selected,
  select,
  disabled,
}: {
  node: AccountNode;
  selected: boolean;
  select: (focus: MapFocus) => void;
  usedBy: Connection[];
  disabled: boolean;
  id: string;
  q?: any;
  u?: any;
  c?: any;
  onRetry: () => void;
}) {
  const text = node.status;
  const windows: any[] = (q?.windows || []).filter((w: any) => Number.isFinite(w.usedPct));
  const f = q?.freellm;
  const failed = u?.runs ? Math.round((100 * u.failed) / u.runs) : 0;
  const models = Object.entries<number>(u?.models || {}).sort((a, b) => b[1] - a[1]);
  const upstream: any[] = f?.providers || [];
  return (
    <article id={'pm-card-' + id} className={cx('acard spotlight-card pm-card', 's-' + node.state, selected && 'sel')}
      onClick={e => {
        if (!(e.target as HTMLElement).closest('a,button,details')) select(selected ? null : { account: id });
      }}
      onMouseMove={trackSpotlight}>
      <header className="acard-head">
        <button type="button" className="acard-title" title={id} aria-pressed={selected} onClick={() => select(selected ? null : {account:id})}>
          <span className={cx('orb', 's-' + node.state)} /><strong>{node.label}</strong>
        </button>
        <span className="acard-badges"><Pill tone={stateTone[node.state]}>{text}</Pill></span>
      </header>
      <div className="acard-meta">
        {q?.plan && <span>{q.plan} · </span>}<span>{u?.runs ?? 0} runs</span>
        {!!u?.runs && <span className={cx(failed > 15 && 'badc')}>· {failed}% failed</span>}
        {!!u?.active && <span>· {u.active} active</span>}
      </div>
      <section className="acard-sec">
        <h4>Quota</h4>
        {q?.stale && <small className="warnc">{q.at ? 'Last known · ' + ago(q.at) : 'Unavailable'} · {q.error}</small>}
        {q?.sharedWith && <small>Shared with {q.sharedWith}</small>}
        {windows.length ? <div className="pv-quota">
          {windows.map(w => {
            const left = Math.floor(1000 - Math.min(100, Math.max(0, w.usedPct)) * 10) / 10;
            return <div className={cx('pv-q', level(left))} key={w.key}>
              <span><span>{w.label}</span><b>{left}% left</b></span>
              <i><em style={{width: left + '%'}} /></i>
              <small>{w.resetsAt ? resets(w.resetsAt) : 'Reset time unavailable'}</small>
            </div>;
          })}
        </div> : <div className="now-row idle">{f?.tokensRemaining != null ? fmtTok(f.tokensRemaining) + ' tokens left' : f ? fmtTok(f.tokensUsed) + ' tokens used · No cap reported' : q && !q.ok ? (q.stale ? 'Quota stale' : 'Quota unavailable') : 'No reported limit'}</div>}
      </section>
      <section className="acard-sec">
        <h4><Shuffle size={12} /> Routes · {usedBy.length}</h4>
        <div className="chips">
          {usedBy.slice(0, 3).map(t => <button type="button" className="tchip k-t3" key={t.id} onClick={() => select({route:t.id})}>
            <span className="tdot" />{t.route.name}</button>)}
          {usedBy.length > 3 && <button type="button" className="tchip k-agent" onClick={() => select({account:id})}>+{usedBy.length - 3} more</button>}
          {!usedBy.length && <span className="small muted">No saved routes</span>}
        </div>
      </section>
        {c && (
          <div className="pv-alert">
            <span>
              <b>Paused.</b> {c.reason || 'Quota or provider error'} ({ago(c.failedAt)})
            </span>
            <button type="button" className="px-btn" disabled={disabled} onClick={onRetry}>
              Try again now
            </button>
          </div>
        )}
      <details className="pm-details">
        <summary>Quota &amp; model details</summary>
        <div className="pv-body" tabIndex={0} role="group" aria-label={id + ' details'}>
          {node.label !== id && <p className="px-note">{id}</p>}
        {q && !q.ok && (
          <p className="px-note">
            {q.error}
            {q.stale ? ` Showing quota from ${ago(q.at)}.` : ''}
          </p>
        )}
        <div className="pv-quota">
          {windows.map((w) => {
            const left = Math.floor(1000 - Math.min(100, Math.max(0, w.usedPct)) * 10) / 10;
            return (
              <div key={w.key} className={cx('pv-q', level(left))}>
                <span>
                  <span>{w.label}</span>
                  <b>{left}% left</b>
                </span>
                <i
                  role="meter"
                  aria-valuenow={left}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-label={`${w.label}: quota left`}
                >
                  <em style={{ width: `${left}%` }} />
                </i>
                <small>{w.resetsAt ? resets(w.resetsAt) : 'No reset time given'}</small>
                {w.limit != null && w.remaining != null && (
                  <small>
                    {fmtTok(w.used ?? Math.max(0, w.limit - w.remaining))} of {fmtTok(w.limit)} {w.unit || ''} used
                  </small>
                )}
                {w.locked && <small>{w.locked}</small>}
              </div>
            );
          })}
          {f && (
            <div className="pv-q">
              <span>
                <span>Free pool</span>
                <b>
                  {f.tokensRemaining != null
                    ? `${fmtTok(f.tokensRemaining)} left`
                    : `${fmtTok(f.tokensUsed)} used`}
                </b>
              </span>
              <small>
                {f.uncappedTokensUsed > 0
                  ? `${fmtTok(f.tokensUsed)} total used (${fmtTok(f.cappedTokensUsed)} capped · ${fmtTok(f.uncappedTokensUsed)} rate-limited) · `
                  : f.tokensRemaining != null
                    ? `${fmtTok(f.tokensUsed)} tokens used · `
                    : ''}
                {f.requests} requests
              </small>
              {f.resetsAt && <small>{resets(f.resetsAt)}</small>}
            </div>
          )}
          {q && !windows.length && !f && <p className="px-muted">No quota data.</p>}
          {q?.extra && (
            <p className="px-muted">
              Extra usage: {q.extra.usedCredits ?? 0} of {q.extra.limit ?? '∞'} {q.extra.currency || ''}
            </p>
          )}
        </div>
        <div className="pv-act">
          <p>
            {u ? (
              <>
                {u.runs} runs · <span className={cx(failed > 15 && 'badc')}>{failed}% failed</span> ·{' '}
                {secs(u.avgSec)} usual · {u.threads} threads{u.lastAt ? ` · used ${ago(u.lastAt)}` : ''}
              </>
            ) : (
              'No runs in this window'
            )}
          </p>
          {u && <Sparkline data={u.hourly} width={240} height={22} />}
        </div>
        <dl className="pv-more">
          {models.length > 0 && (
            <>
              <dt>Models used</dt>
              {models.map(([m, n]) => (
                <dd key={m} className="pv-pair">
                  <span title={m}>{m}</span>
                  <small>
                    {n} {n === 1 ? 'run' : 'runs'}
                  </small>
                </dd>
              ))}
            </>
          )}
          {upstream.length > 0 && (
            <>
              <dt>{upstream.length} upstream providers</dt>
              {upstream.map((x) => {
                const left =
                  x.quota?.limit > 0 && x.quota?.remaining != null
                    ? `${fmtTok(x.quota.remaining)} of ${fmtTok(x.quota.limit)} ${x.quota.metric} left`
                    : x.requestsRemainingPct != null
                      ? `${x.requestsRemainingPct}% requests left`
                      : x.bestLabel || '';
                const more = [
                  x.status,
                  x.tokensUsed > 0 && `${fmtTok(x.tokensUsed)} used`,
                  left,
                  x.resumeAt && `back in ${until(x.resumeAt)}`,
                ]
                  .filter(Boolean)
                  .join(' · ');
                return (
                  <dd key={x.platform} className="pv-pair" title={more}>
                    <span>
                      <i className={cx('px-dot', x.status === 'healthy' ? 'ok' : 'warn')} />
                      {x.name}
                    </span>
                    <small>
                      {x.resumeAt
                        ? `back in ${until(x.resumeAt)}`
                        : x.requestsRemainingPct != null
                          ? `${x.requestsRemainingPct}% left`
                          : x.tokensUsed > 0
                            ? `${fmtTok(x.tokensUsed)} used`
                            : x.status}
                    </small>
                  </dd>
                );
              })}
            </>
          )}
          {(q?.pools || []).map((p: any, i: number) => (
            <Fragment key={i}>
              <dt>
                {p.models.every((m: string) => slug(m).startsWith('gemini-'))
                  ? `${p.models.length} Gemini models share it`
                  : `${p.models.length} models share it`}
              </dt>
              <dd>
                <b>{p.remainingPct}% left</b> · {p.models
                  .map((m: string) => slug(m).replace(/^gemini-/, ''))
                  .sort()
                  .join(', ')}
                {p.resetsAt && windows.every((w) => w.resetsAt !== p.resetsAt) ? ` · ${resets(p.resetsAt)}` : ''}
              </dd>
            </Fragment>
          ))}
        </dl>
        </div>
      </details>
    </article>
  );
}

const stateTone: Record<string, string> = { failed: 'bad', asking: 'warn', working: 'info', done: 'ok', idle: '' };
const toneState: Record<string, string> = { bad: 'failed', warn: 'asking', info: 'working', ok: 'done' };

function Overview({ tabs, view }: { tabs: ReactNode; view: string }) {
  const { auto } = useAdmin();
  const { modal, closeModal, confirm, act, toast } = useUi();
  const [hours, setHours] = useState(24);
  const [data, setData] = useState<any>(null);
  const [err, setErr] = useState('');
  const [focus, setFocus] = useState<MapFocus>(null);
  const [expanded, setExpanded] = useState(false);
  const [search, setSearch] = useState('');
  const [changes, setChanges] = useState<any[]>([]);
  const [auditError, setAuditError] = useState('');
  const [activitySearch, setActivitySearch] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [feed, setFeed] = useState('chats');
  const [quota, setQuota] = useState<any>(null);
  const [quotaErr, setQuotaErr] = useState('');

  const loadChanges = useCallback(async () => {
    if (view !== 'activity' || feed !== 'changes') return;
    try {
      const audit = await api('/api/audit');
      setChanges(
        audit.entries.filter((e: any) =>
          [
            'providers.routing',
            'providers.activate',
            'providers.switch',
            'control.rule',
            'control.private',
            'smart.save',
          ].includes(e.action),
        ),
      );
      setAuditError('');
    } catch (e: any) {
      setAuditError(e.message);
    }
  }, [view, feed]);
  useEffect(() => {
    loadChanges();
  }, [loadChanges]);
  usePoll(loadChanges, 30000, auto && view === 'activity' && feed === 'changes');
  const load = useCallback(async () => {
    try {
      setData({ ...(await api(`/api/providers?hours=${hours}`)), checkedAt: Date.now() });
      setErr('');
    } catch (e: any) {
      setErr(e.message);
    }
  }, [hours]);
  useEffect(() => {
    load();
  }, [load]);
  usePoll(load, 15_000, auto);

  const loadQuota = useCallback(async (force = false) => {
    try {
      setQuota(await api(`/api/providers/quotas${force ? '?refresh=1' : ''}`));
      setQuotaErr('');
    } catch (e: any) {
      setQuotaErr(e.message);
    }
  }, []);
  useEffect(() => {
    loadQuota();
  }, [loadQuota]);
  usePoll(() => loadQuota(), 60_000, auto);

  if (!data)
    return (
      <div className="px-view">
        <div className="px-bar">{tabs}</div>
        <Empty>{err ? `Could not load providers: ${err}` : 'Loading…'}</Empty>
      </div>
    );

  const cd: Record<string, any> = data.cooldowns || {};
  const R = data.routing;
  const switchChat = (c: any) =>
    modal(
      'Switch provider',
      <SwitchEditor
        chat={c}
        catalog={data.modelCatalog}
        onDone={(r) => {
          closeModal();
          if (!r) return;
          toast(r.ok ? `Switched to ${r.model} (${r.provider})` : `Switch failed: ${r.note}`, r.ok ? 'ok' : 'bad');
          load();
        }}
      />,
    );
  const clearCd = async (p?: string) => {
    if (
      !(await confirm(
        p ? `Try ${p} again?` : 'Try all paused providers again?',
        'This clears the pause for future requests. It cannot restore quota.',
        'Try again',
      ))
    )
      return;
    await act(() => api('/api/cooldowns/clear', { method: 'POST', body: { provider: p } }), 'Cooldown cleared');
    load();
  };

  const s = data.stats;
  const usage: Record<string, any> = Object.fromEntries(data.usage.map((u: any) => [u.instance, u]));
  const quotas: Record<string, any> = quota?.providers || {};
  const paused = Object.keys(cd);

  const routes: Route[] = [
    { key: 'global', name: 'WhatsApp tasks', value: R.global },
    { key: 'helper', name: 'Helper', value: R.helper },
    { key: 'qa', name: `QA review${R.qa.enabled ? '' : ' (off)'}`, value: R.qa },
    {
      key: 'brainRead',
      name: 'Brain read',
      value: R.brainRead || { primary: null, fallbacks: [] },
    },
    {
      key: 'brainLearn',
      name: 'Brain learn',
      value: R.brainLearn || { primary: null, fallbacks: [] },
    },
    {
      key: 'brainQa',
      name: 'Brain Q&A',
      value: R.brainQa || { primary: null, fallbacks: [] },
    },
    ...Object.entries(R.projects).map(([name, p]: any) => ({
      key: 'project',
      name,
      value: p,
      project: name,
    })),
  ];

  const graph = connections(routes);
  const ids = [...new Set<string>([
    ...data.modelCatalog.instances.map((i: any) => i.id),
    ...data.usage.map((u: any) => u.instance),
    ...Object.keys(quotas), ...Object.keys(cd),
    ...graph.flatMap(t => t.steps.map(s => s.target.provider)),
  ])];
  const accounts: AccountNode[] = ids.map(id => {
    const instance = data.modelCatalog.instances.find((i: any) => i.id === id);
    const [tone, label] = instance && !instance.enabled ? ['warn', 'Disabled'] :
      status(quotaErr ? null : quotas[id], usage[id], cd[id]);
    return { id, label: instance?.label || id, state: toneState[tone] || 'idle', status: label, active: !!usage[id]?.active };
  });
  const select = (next: MapFocus) => {
    setFocus(next);
    if (next && 'account' in next) setSearch('');
    if (next) window.requestAnimationFrame?.(() => {
      const pane = document.querySelector('.pm-routes');
      if (pane) pane.scrollTop = 0;
      if ('account' in next) {
        const card = document.getElementById('pm-card-' + next.account);
        const grid = card?.parentElement;
        if (card && grid && grid.scrollHeight > grid.clientHeight) grid.scrollTop = Math.max(0, card.offsetTop - 10);
      }
    });
  };
  const activeRoute = focus && 'route' in focus ? graph.find(t => t.id === focus.route) : null;
  const rank = (a: AccountNode) => a.state === 'failed' ? 0 : a.state === 'asking' ? 1 : a.active ? 2 : 3;
  const activityMatch = (text: string) => text.toLowerCase().includes(activitySearch.trim().toLowerCase());
  const chats = data.chats.filter((c: any) =>
    activityMatch([c.name, c.project, c.thread?.model, c.thread?.provider].join(' ')),
  );
  const handoffs = data.handoffs.filter((h: any) =>
    activityMatch(
      [h.project, h.title, h.status, h.to?.provider, h.to?.model, ...h.from.map((x: Sel) => x.provider)].join(' '),
    ),
  );
  const events = data.events.filter((e: any) => activityMatch(e.text));
  const match = (text: string) => text.toLowerCase().includes(search.toLowerCase().trim());
  const shown = accounts.filter(({id}) =>
    (!activeRoute || activeRoute.steps.some(s => s.target.provider === id)) &&
    match(
      [
        id,
        data.modelCatalog.instances.find((i: any) => i.id === id)?.label,
        ...(data.modelCatalog.models[id] || []).map((m: any) => m.slug),
      ].join(' '),
    ),
  ).sort((a, b) => rank(a) - rank(b));
  return (
    <div className="px-view">
      <div className="px-bar">
        {tabs}
        {view !== 'providers' && (
          <p className="pv-figs">
            <span>
              <b>{s.runs}</b> runs
            </span>
            <span className={cx(s.failed > 0 && s.failed / s.runs > 0.15 && 'badc')}>
              <b>{s.failed}</b> failed
            </span>
            <span>
              <b>{data.active}</b> running
            </span>
            <span title={`${s.handoffs} in total`}>
              <b>{s.handoffsInWindow}</b> handoffs
            </span>
          </p>
        )}
        <div className="px-tools">
          {view === 'accounts' && paused.length > 1 && (
            <button type="button" className="px-btn" onClick={() => clearCd()}>
              Retry all paused
            </button>
          )}
          <span className="px-muted">
            {quota?.at ? `Quota checked ${ago(quota.at)}` : quotaErr ? 'Quota not available' : 'Checking quota…'}
          </span>
          {view !== 'providers' && (
            <Segmented
              className="px-window"
              label="Time window"
              value={String(hours)}
              options={HOURS.map(([k, l]) => [String(k), l])}
              onChange={(v) => setHours(Number(v))}
            />
          )}
          <Btn className="small" onClick={() => Promise.all([load(), loadQuota(true), loadChanges()])}>
            <RefreshCw size={14} /> Refresh
          </Btn>
        </div>
      </div>
      {(data.bridgeError || err) && (
        <p className="badc small px-alert" role="alert">
          {data.bridgeError ? `The bridge is not answering: ${data.bridgeError}` : `Refresh failed: ${err}`}
        </p>
      )}

      {quotaErr && (
        <p role="alert" className="warnc small">
          Quota refresh failed. Previously loaded limits may be stale.
        </p>
      )}
      <div hidden={view !== 'providers'} className="pr-wrap">
        <RouteWorkspace
          routes={routes}
          data={data}
          quotas={quotaErr ? {} : quotas}
          refresh={load}
          visible={view === 'providers'}
        />
      </div>
      {view === 'performance' && <Execution hours={hours} checkedAt={data.checkedAt} quotas={quotas} />}
      {view === 'quotas' && <QuotaMonitor accounts={accounts} quotas={quotas} hours={hours} at={quota?.at} failed={!!quotaErr} />}
      {view === 'accounts' && (
        <div className={cx('pm-board', expanded && 'pm-expanded')}>
          <ProviderMap accounts={accounts} routes={graph} focus={focus} select={select}
            expanded={expanded} toggle={() => setExpanded(v => !v)} />
          <section className="panel pm-cards" hidden={expanded}>
            <div className="panel-head">
              <h2 className="qtitle"><Server size={16} /> Providers <small>{shown.length} / {accounts.length}</small></h2>
              {activeRoute && <button className="btn small" onClick={() => select(null)}>{activeRoute.route.name} ×</button>}
              <input type="search" placeholder="Find provider or model" aria-label="Find a provider"
                value={search} onChange={e => setSearch(e.target.value)} />
            </div>
            <div className="agent-grid pr-accounts">
              {shown.map(node => {
                const id = node.id;
                return <ProviderCard key={id} id={id} node={node} select={select}
                  selected={!!focus && 'account' in focus && focus.account === id}
                  q={quotaErr ? { ...quotas[id], ok: false, stale: true } : quotas[id]}
                  u={usage[id]} c={cd[id]} onRetry={() => clearCd(id)}
                  disabled={data.modelCatalog.instances.some((i: any) => i.id === id && !i.enabled)}
                  usedBy={graph.filter(t => t.steps.some(s => s.target.provider === id))} />;
              })}
              {!shown.length && <Empty>{activeRoute && !activeRoute.steps.length ? 'No explicit provider. Open the route to preview its defaults.' : 'No matching accounts.'}</Empty>}
            </div>
          </section>
        </div>
      )}
      {view === 'activity' && (
        <div className="px-sheet pr-activity">
          <section className="feed">
            <input
              type="search"
              aria-label="Filter provider activity"
              placeholder="Filter activity"
              value={activitySearch}
              onChange={(e) => setActivitySearch(e.target.value)}
            />
            <Segmented
              className="px-feeds"
              label="Activity"
              value={feed}
              onChange={setFeed}
              options={[
                ['chats', `Live chats ${chats.length}`],
                ['handoffs', `Handoffs ${handoffs.length}`],
                ['events', `Failures ${events.length}`],
                ['changes', 'Changes'],
              ]}
            />
            {feed === 'chats' &&
              (chats.length ? (
                <ul className="ac">
                  {chats.map((c: any) => (
                    <li key={c.chat}>
                      <div className="px-two">
                        <span className="clamp-1">
                          <b>{c.name}</b>{' '}
                          <span className="px-muted">
                            {c.project}
                            {c.busy ? ' · running' : ''}
                          </span>
                        </span>
                        <span className="px-muted clamp-1">
                          {c.thread ? (
                            <>
                              {c.thread.model} · {ago(c.updatedAt)} ·{' '}
                              {c.thread.link ? (
                                <a href={threadHref(c.thread.link)} target="_blank" rel="noopener noreferrer">
                                  {c.thread.title || 'open thread'}
                                </a>
                              ) : (
                                c.thread.title
                              )}
                            </>
                          ) : (
                            'thread not found'
                          )}
                        </span>
                      </div>
                      <button className="px-btn" disabled={!c.thread} onClick={() => switchChat(c)}>
                        Switch
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <Empty>No chat has an open thread right now.</Empty>
              ))}
            {feed === 'handoffs' &&
              (handoffs.length ? (
                <ul className="ac">
                  {handoffs.map((h: any) => (
                    <li key={h.id} className="stack">
                      <button
                        type="button"
                        className="px-two px-row-btn"
                        aria-expanded={open === h.id}
                        onClick={() => setOpen(open === h.id ? null : h.id)}
                      >
                        <span className="clamp-1">
                          <b>
                            {h.from.map((f: Sel) => f.model || '?').join(', ')} → {h.to.model || '?'}
                          </b>
                        </span>
                        <span className="px-muted clamp-1">
                          {ago(h.at)} · {h.title || h.threadId}
                          {h.project ? ` · ${h.project}` : ''}
                        </span>
                      </button>
                      {open === h.id && (
                        <div className="px-open">
                          <dl className="kv">
                            <dt>When</dt>
                            <dd>
                              {fmtTime(h.at)} · {h.status}
                            </dd>
                            <dt>Carried over</dt>
                            <dd>
                              {h.messages == null ? "Provider retry" : `${h.messages} messages (${h.userMessages} from the user)`}
                              {h.covered ? `, runs ${h.covered.from} to ${h.covered.to}` : ''},{' '}
                              {h.strategy.replace(/_/g, ' ')}
                            </dd>
                            {h.lastUser && (
                              <>
                                <dt>Last ask</dt>
                                <dd>{h.lastUser}</dd>
                              </>
                            )}
                            {h.current && (
                              <>
                                <dt>Thread now on</dt>
                                <dd>
                                  <Chip s={h.current} />
                                </dd>
                              </>
                            )}
                            <dt>Summary</dt>
                            <dd>{h.summary}</dd>
                          </dl>
                          {h.link && (
                            <a href={threadHref(h.link)} target="_blank" rel="noopener noreferrer">
                              View thread <ExternalLink size={11} />
                            </a>
                          )}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <Empty>No handoffs yet. One appears when a thread moves to another model.</Empty>
              ))}
            {feed === 'changes' &&
              (auditError ? (
                <p role="alert">{auditError}</p>
              ) : changes.length ? (
                <ul className="ac">
                  {changes
                    .filter((c) =>
                      activityMatch(
                        [c.scope, c.action, c.project, c.user, c.activation, ...(c.after || [])].join(' '),
                      ),
                    )
                    .map((c, i) => (
                      <li className="stack" key={i}>
                        <strong>
                          {c.project || c.scope || c.action} · {c.activation || c.result || c.mode || c.action}
                        </strong>
                        <small className="px-muted">
                          {fmtTime(c.at)} · {c.user || 'Dashboard'}
                        </small>
                        {Array.isArray(c.after) && (
                          <p>
                            {c.before?.join(' → ') || 'Inherited'} → {c.after.join(' → ') || 'Inherited'}
                          </p>
                        )}
                      </li>
                    ))}
                </ul>
              ) : (
                <Empty>No recent provider changes.</Empty>
              ))}
            {feed === 'events' &&
              (events.length ? (
                <div className="px-log">
                  <LogView lines={events} />
                </div>
              ) : (
                <Empty>No pauses or automatic switches lately.</Empty>
              ))}
          </section>
        </div>
      )}
    </div>
  );
}
