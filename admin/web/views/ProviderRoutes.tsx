'use client';
import { useState, useEffect } from 'react';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { api } from '@/lib/api';
import { useUi } from '@/components/ui';
import { Picker, type Sel } from './ProviderPicker';
export type Route = {
  key: string;
  name: string;
  project?: string;
  value: { primary: Sel | null; fallbacks?: Sel[]; enabled?: boolean };
};
type Draft = { primary: Sel | null; fallbacks?: Sel[] };
type Preview = { source: string; chain: Sel[]; affected: string[]; paused?: string[] };
export const routeId = (r: Route) => (r.project ? 'project/' + r.project : r.key);
const emptyStep = (): Sel => ({ provider: '', model: '', options: [] });
export const modelLabel = (s: Sel) => [s.provider, s.model, ...(s.options || [])].join(' / ');
const summarize = (d: Draft) =>
  [d.primary ? modelLabel(d.primary) : 'Use defaults', ...(d.fallbacks || []).map(modelLabel)].join(' → ');
const descriptions: Record<string, string> = {
  brainLearn: 'Extract lasting facts from T3 threads. Reply indexing runs independently.',
  brainRead: 'Read chat history during nightly processing. Other Brain tasks can share this route.',
  brainQa: 'Answer questions with saved memories.',
  global: 'Set the base route before chat rules and task-specific choices.',
  helper: 'Run background support tasks.',
  qa: 'Review completed work. Selecting a model does not enable QA.',
  project: 'Override the primary for this project. The remaining steps come from WhatsApp tasks.',
};
function hashRoute() {
  try { return decodeURIComponent(location.hash.split('/')[2] || ''); } catch { return ''; }
}
export function RouteWorkspace({
  routes,
  data,
  quotas,
  refresh,
  visible,
}: {
  routes: Route[];
  data: any;
  quotas: any;
  refresh: () => Promise<void>;
  visible: boolean;
}) {
  const [id, setId] = useState(() => {
    const target = hashRoute();
    return routes.some((r) => routeId(r) === target) ? target : 'brainLearn';
  });
  const requested = routes.find(r => routeId(r) === hashRoute());
  const [order, setOrder] = useState(0);
  const [filter, setFilter] = useState('');
  const [compact, setCompact] = useState(false);
  useEffect(() => {
    try {
      setCompact(localStorage.getItem('providers.compact') === '1');
    } catch {}
  }, []);

  const [edit, setEdit] = useState<{ base: Draft; draft: Draft; revision: string } | null>(null);
  const [review, setReview] = useState(false);
  const [simulate, setSimulate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState<{ activation: string; revision: string; before: Draft } | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewError, setPreviewError] = useState('');
  const [refreshId, retryPreview] = useState(0);
  const { confirm } = useUi();
  const [announcement, announce] = useState('');
  useEffect(() => {
    if (!visible || edit || busy) return;
    const target = hashRoute();
    if (target && target !== id && routes.some((r) => routeId(r) === target)) {
      setId(target);
      setReceipt(null);
      setSimulate(false);
      setPreview(null);
    }
  }, [visible, edit, busy, id, routes]);
  useEffect(() => {
    if (visible && review) document.querySelector<HTMLElement>('.pr-diff')?.focus();
  }, [review, visible]);
  const groups = [
    ['Knowledge', 'brainLearn', 'brainRead', 'brainQa'],
    ['Operations', 'global', 'helper', 'qa'],
    ['Projects', 'project'],
  ];
  const ordered = groups.flatMap(([, ...keys]) => keys.flatMap((k) => routes.filter((r) => r.key === k)));
  const route = ordered.find((r) => routeId(r) === id) || ordered[0];
  const { key: scope, project, value } = route;
  const isBrain = scope.startsWith('brain'),
    hasBackups = scope !== 'project';
  const canInherit = isBrain || scope === 'project';
  const current: Draft = { primary: value.primary, ...(hasBackups ? { fallbacks: value.fallbacks || [] } : {}) };
  const draft = edit?.draft || (!canInherit && !current.primary ? { ...current, primary: emptyStep() } : current),
    base = edit?.base || current,
    revision = edit?.revision || data.revision;
  const conflict = !!edit && (revision !== data.revision || routeId(route) !== id);
  const steps = [...(draft.primary ? [draft.primary] : []), ...(draft.fallbacks || [])];
  const invalid = steps.some((x) => !x.provider || !x.model)
    ? 'Choose a provider and model for every step.'
    : new Set(steps.map((x) => JSON.stringify([x.provider, x.model]))).size !== steps.length
      ? 'Choose distinct provider and model pairs.'
      : steps.some((x) => data.modelCatalog.instances.some((i: any) => i.id === x.provider && !i.enabled))
        ? 'Replace disabled providers before saving.'
        : '';
  const refreshTime = data.checkedAt;
  const body = JSON.stringify({ scope, project, revision, ...draft });
  useEffect(() => {
    if (!visible) return;
    let stale = false;
    setPreviewError('');
    if (invalid || conflict) {
      setPreview(null);
      return;
    }
    const timer = setTimeout(
      () =>
        api('/api/providers/preview', { method: 'POST', body: JSON.parse(body) })
          .then((r) => {
            if (!stale) setPreview(r);
          })
          .catch((e) => {
            if (!stale) {
              setPreview(null);
              setPreviewError(e.message);
            }
          }),
      220,
    );
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [body, visible, invalid, conflict, refreshId, refreshTime]);
  useEffect(() => {
    if (!edit) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [edit]);
  function change(next: Draft) {
    setPreview(null);
    setError('');
    setReview(false);
    retryPreview((x) => x + 1);
    setEdit(JSON.stringify(base) === JSON.stringify(next) ? null : { base, draft: next, revision });
  }
  function clear() {
    setOrder((n) => n + 1);
    setEdit(null);
    setReview(false);
    setSimulate(false);
    setError('');
    setPreview(null);
    retryPreview((x) => x + 1);
  }
  async function choose(next: string) {
    if (next === id || busy) return;
    if (
      edit &&
      !(await confirm(
        'Discard draft?',
        'Your unsaved changes to ' + route.name + ' will be lost.',
        'Discard',
        true,
      ))
    )
      return;
    clear();
    setReceipt(null);
    setId(next);
    window.history.replaceState(null, '', '#providers/providers/' + encodeURIComponent(next));
    document.querySelector('.pr-wrap')?.scrollTo?.({ top: 0 });
  }
  function updateSteps(list: Sel[]) {
    change({
      primary: draft.primary ? list[0] : null,
      ...(hasBackups ? { fallbacks: list.slice(draft.primary ? 1 : 0) } : {}),
    });
  }
  function move(i: number, delta: number) {
    const next = [...steps];
    [next[i], next[i + delta]] = [next[i + delta], next[i]];
    setOrder((n) => n + 1);
    updateSteps(next);
    announce(next[i + delta].model + ' moved to position ' + (i + delta + 1));
    window.requestAnimationFrame?.(() =>
      document
        .querySelectorAll<HTMLElement>('.pr-step')
        [i + delta]?.querySelector<HTMLElement>('button:not(:disabled)')
        ?.focus(),
    );
  }
  async function apply(action: 'save' | 'restart' | 'retry') {
    if (busy || conflict || (action !== 'retry' && !edit)) return;
    if (
      action === 'restart' &&
      !(await confirm(
        'Restart the bridge?',
        data.bridgeError
          ? 'Running task count is unknown. A restart can interrupt work.'
          : data.active + ' active tasks. Restarting can interrupt work.',
        'Save and restart',
        true,
      ))
    )
      return;
    setBusy(true);
    setError('');
    try {
      const res =
        action === 'retry'
          ? await api('/api/providers/activate', { method: 'POST', body: { scope, revision: receipt?.revision } })
          : await api('/api/providers/routing', {
              method: 'PUT',
              body: { ...JSON.parse(body), restart: action === 'restart' },
            });
      setReceipt({
        activation: res.activation,
        revision: res.revision,
        before: action === 'retry' ? receipt!.before : base,
      });
      clear();
      await refresh();
    } catch (e: any) {
      setError(e.message);
      await refresh();
    } finally {
      setBusy(false);
    }
  }
  const results: Record<string, string> = {
    saved: 'Saved. New tasks read the updated configuration.',
    verified: 'Brain confirmed the saved route.',
    unconfirmed: 'Saved. Live update unconfirmed.',
    'bridge-ready': 'Saved. The bridge restarted and is responding.',
    'restart-unconfirmed': 'Saved. Bridge restart unconfirmed.',
    superseded: 'Another change replaced this save. Reload the latest configuration.',
  };
  function availability(x: Sel) {
    const q = quotas[x.provider],
      cd = data.cooldowns?.[x.provider];
    if (isBrain ? preview?.paused?.includes(x.provider) : cd) return 'Paused';
    if (data.modelCatalog.instances.some((i: any) => i.id === x.provider && !i.enabled)) return 'Disabled';
    if (!q?.ok || q.stale || !q.windows?.some((w: any) => Number.isFinite(w.usedPct))) return 'Unknown';
    return q.windows.some((w: any) => w.usedPct >= 99.5) ? 'Used up' : 'Available';
  }
  const chain = preview?.chain || [];
  const customize = () => {
    if (base.primary) {
      change(base);
      return;
    }
    change({
      ...draft,
      primary: chain[0] || emptyStep(),
      ...(isBrain ? { fallbacks: chain.slice(1) } : {}),
    });
  };
  const selected = chain.findIndex(
    (x, i) =>
      !(simulate && i === 0) && !['Paused', 'Disabled', ...(isBrain ? [] : ['Used up'])].includes(availability(x)),
  );
  const inheritText =
    scope === 'project'
      ? 'Use WhatsApp tasks'
        : scope === 'brainRead'
          ? 'Use Brain defaults'
          : 'Follow Brain read or local defaults';
  const matches = (r: Route) =>
    [r.name, r.value.primary?.model, r.value.primary?.provider, ...(r.value.fallbacks || []).map(modelLabel)]
      .join(' ')
      .toLowerCase()
      .includes(filter.trim().toLowerCase());
  return (
    <div className={compact ? 'pr-layout pr-compact' : 'pr-layout'}>
      <aside className="pr-rail">
        <input
          type="search"
          aria-label="Find task or model"
          placeholder="Find task or model"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        {groups.map(([group, ...keys]) => {
          const items = ordered.filter((r) => keys.includes(r.key) && matches(r));
          return items.length ? (
            <div key={group}>
              <h4>{group}</h4>
              {items.map((r) => (
                <button key={routeId(r)} aria-pressed={routeId(r) === id} onClick={() => choose(routeId(r))}>
                  <strong>{r.name}</strong>
                  <small>{r.value.primary?.model || 'Inherited'}</small>
                </button>
              ))}
            </div>
          ) : null;
        })}
        {!ordered.some(matches) && <p className="small muted">No matching tasks</p>}
      </aside>
      <div className="pr-main acard s-working" key={id}>
        <label className="pr-mobile">
          Task
          <select value={id} onChange={(e) => choose(e.target.value)}>
            {ordered.map((r) => (
              <option key={routeId(r)} value={routeId(r)}>
                {r.project ? 'Project · ' : ''}
                {r.name}
              </option>
            ))}
          </select>
        </label>
        <span className="sr-only" role="status">
          {announcement}
        </span>
        <div className="pr-head">
          <h2>{route.name}</h2>
          <span className="pr-tag">{edit ? 'Unsaved draft' : draft.primary ? 'Custom route' : 'Inherited'}</span>
        </div>
        {edit && requested && routeId(requested) !== id && <div role="status" className="pr-notice">
          You have an unsaved draft for {route.name}.
          <button className="px-btn" onClick={() => choose(routeId(requested))}>Switch to {requested.name}</button>
        </div>}
        <p className="px-muted">{descriptions[scope]}</p>
        <label className="row-check pr-density">
          <input
            type="checkbox"
            checked={compact}
            onChange={(e) => {
              setCompact(e.target.checked);
              try {
                localStorage.setItem('providers.compact', e.target.checked ? '1' : '0');
              } catch {}
            }}
          />
          Compact layout
        </label>
        {conflict && (
          <div className="pr-notice warnc" role="alert">
            Settings changed since you started editing. Current route · {summarize(current)}{' '}
            <button className="px-btn" onClick={clear}>
              Discard and reload
            </button>
          </div>
        )}
        {error && (
          <p role="alert" className="badc">
            {error}
          </p>
        )}
        {receipt && !edit && (
          <div className="pr-notice" role="status">
            {receipt.revision !== data.revision && !busy
              ? 'Settings changed since the last save. Review the current route.'
              : results[receipt.activation] || 'Saved. Check the running service.'}
            {receipt.revision === data.revision && (
              <>
                {receipt.activation === 'unconfirmed' && (
                  <button className="px-btn" disabled={busy} onClick={() => apply('retry')}>
                    Retry live update
                  </button>
                )}
                <button
                  className="px-btn"
                  disabled={busy || (!receipt.before.primary && !canInherit)}
                  onClick={() => {
                    change(receipt.before);
                    setReview(true);
                  }}
                >
                  Review undo
                </button>
              </>
            )}
          </div>
        )}
        {review ? (
          <div className="pr-diff" tabIndex={-1}>
            <h4>Before</h4>
            <p>{summarize(base)}</p>
            <h4>After</h4>
            <p>{summarize(draft)}</p>
            {preview?.affected.length ? (
              <p className="warnc">Shared settings may affect {preview.affected.join(', ')}.</p>
            ) : null}
            <small>
              {isBrain
                ? 'Brain will reload and verify this route.'
                  : 'Save for future tasks. Restart only if required.'}
            </small>
          </div>
        ) : (
          <fieldset className="pr-fields" disabled={busy}>
            {canInherit && (
              <label className="row-check">
                <input
                  type="checkbox"
                  checked={!draft.primary}
                  onChange={(e) => {
                    if (!e.target.checked) {
                      customize();
                      return;
                    }
                    change({
                      primary: null,
                      ...(hasBackups
                        ? { fallbacks: isBrain && scope !== 'brainRead' ? [] : draft.fallbacks }
                        : {}),
                    });
                  }}
                />
                {inheritText}
              </label>
            )}
            {!draft.primary && canInherit && (
              <div className="pr-inherited">
                <h4>{preview?.source || 'Default route'}</h4>
                {chain.map((x, i) => (
                  <div key={i}>
                    <span>{i ? 'Backup ' + i : 'Primary'}</span>
                    <strong>{x.model}</strong>
                    <small>{[x.provider, ...(x.options || [])].join(' · ')}</small>
                  </div>
                ))}
                <button type="button" className="btn small" onClick={customize}>
                  Customize for {route.name}
                </button>
              </div>
            )}
            {steps.map((x, i) => (
              <div className="pr-step" key={i}>
                <div className="pr-head">
                  <div className="pr-title">
                    <span>{draft.primary ? i + 1 : i + 2}</span>
                    {!i && draft.primary ? 'Primary' : 'Backup ' + (draft.primary ? i : i + 1)}{' '}
                    <small
                      className={
                        availability(x) === 'Available' ? 'okc' : availability(x) === 'Unknown' ? 'muted' : 'warnc'
                      }
                    >
                      {availability(x)}
                    </small>
                  </div>
                  <div className="pr-tools">
                    <button
                      className="btn ghost icon small"
                      aria-label={'Move step ' + (i + 1) + ' up'}
                      disabled={!i}
                      onClick={() => move(i, -1)}
                    >
                      <ArrowUp size={15} />
                    </button>
                    <button
                      className="btn ghost icon small"
                      aria-label={'Move step ' + (i + 1) + ' down'}
                      disabled={i === steps.length - 1}
                      onClick={() => move(i, 1)}
                    >
                      <ArrowDown size={15} />
                    </button>
                    {(i > 0 || !draft.primary) && (
                      <button
                        className="btn ghost icon small"
                        aria-label={'Remove backup ' + (draft.primary ? i : i + 1)}
                        onClick={() => {
                          setOrder((n) => n + 1);
                          updateSteps(steps.filter((_, j) => j !== i));
                        }}
                      >
                        <Trash2 size={15} />
                      </button>
                    )}
                  </div>
                </div>
                {quotas[x.provider]?.ok && !quotas[x.provider].stale && (
                  <div className="pv-quota">
                    {quotas[x.provider].windows?.map((w: any) => (
                      <div className="pv-q" key={w.key}>
                        <span><span>{w.label}</span><b>{Math.max(0, Math.floor(1000 - w.usedPct * 10) / 10)}% left</b></span>
                        {w.resetsAt && <small>Reset · {new Date(w.resetsAt).toLocaleString('en-IN', {
                          timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit'
                        })} IST</small>}
                      </div>
                    ))}
                  </div>
                )}
                <Picker
                  key={order}
                  title={i || !draft.primary ? 'Backup ' + (draft.primary ? i : i + 1) : 'Primary'}
                  value={x}
                  onChange={(s) => updateSteps(steps.map((v, j) => (j === i ? s : v)))}
                  catalog={data.modelCatalog}
                />
              </div>
            ))}
            {hasBackups && (draft.primary || !isBrain || scope === 'brainRead') && (
              <button className="btn small" onClick={() => updateSteps([...steps, emptyStep()])}>
                <Plus size={14} /> Add backup
              </button>
            )}
          </fieldset>
        )}
      </div>
      <div className="pr-check">
        <div className="pr-preview acard s-idle">
          <div className="pr-head">
            <h4>Route preview</h4>
            {preview && <span className="pr-tag">{preview.source}</span>}
          </div>
          <label className="row-check">
            <input type="checkbox" checked={simulate} onChange={(e) => setSimulate(e.target.checked)} />
            Simulate primary failure
          </label>
          <div role="status">
            {invalid ||
              previewError ||
              (!preview ? (
                conflict ? (
                  'Reload this draft.'
                ) : (
                  'Checking route…'
                )
              ) : selected < 0 ? (
                'No ready backup detected'
              ) : (
                <>
                  <b>{chain[selected].model}</b>
                  <small>
                    {chain[selected].provider} ·{' '}
                    {availability(chain[selected]) === 'Unknown'
                      ? 'Availability unknown'
                      : availability(chain[selected]) === 'Used up'
                        ? 'Quota exhausted'
                        : selected
                          ? 'Next backup'
                          : 'Primary'}
                  </small>
                </>
              ))}
          </div>
          {previewError && (
            <button className="px-btn" onClick={() => retryPreview((x) => x + 1)}>
              Retry preview
            </button>
          )}
          <ol>
            {chain.map((s, i) => (
              <li key={i} className={i === selected ? 'pr-picked' : ''}>
                {s.model}
                <small>
                  {s.provider} · {simulate && !i ? 'Simulated failure' : availability(s)}
                </small>
              </li>
            ))}
          </ol>
          <p className="px-muted">
            {isBrain
              ? 'Brain skips paused providers. If all are paused it retries the configured order.'
              : 'Estimated from account status.'}{' '}
            No model request is sent.
            {['global', 'project'].includes(scope) ? ' Chat rules may override this order.' : ''}
          </p>
        </div>
        <div className="pr-buttons">
          {review ? (
            <>
              <button
                className="btn primary"
                disabled={busy || !preview || conflict || !!invalid}
                onClick={() => apply('save')}
              >
                {busy ? 'Saving…' : isBrain ? 'Save and verify' : 'Save changes'}
              </button>
              {!isBrain && (
                <button
                  className="btn"
                  disabled={busy || !preview || conflict || !!invalid}
                  onClick={() => apply('restart')}
                >
                  Save and restart…
                </button>
              )}
              <button className="btn ghost" disabled={busy} onClick={() => setReview(false)}>
                Back to editing
              </button>
            </>
          ) : (
            <>
              <button
                className="btn primary"
                disabled={!edit || !preview || busy || conflict || !!invalid}
                onClick={() => setReview(true)}
              >
                Review changes →
              </button>
              {edit && (
                <button className="btn ghost" disabled={busy} onClick={clear}>
                  Discard draft
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
