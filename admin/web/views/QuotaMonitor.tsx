'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import type { AccountNode } from './ProviderMap';

type Point = [number, number];
type History = Record<string, Record<string, Point[]>>;
type Forecast = { rate: number; eta: number; resetFirst: boolean };
type Preferences = {
  operations: boolean;
  stallMinutes: number;
  balance: boolean;
  reserve: number;
  backgroundReserve: number;
  delayMinutes: number;
  rotateAccounts: string[];
  enabled: boolean;
  warnings: boolean;
  resets: boolean;
  daily: boolean;
  quiet: boolean;
  low: number;
  critical: number;
  reportHour: number;
  start: number;
  end: number;
};
const stamp = (ms: number) =>
  new Date(ms).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
  });
function countdown(ms: number) {
  if (ms <= 0) return 'Awaiting update';
  const m = Math.ceil(ms / 60000);
  return [m >= 1440 && Math.floor(m / 1440) + 'd', m >= 60 && (Math.floor(m / 60) % 24) + 'h', (m % 60) + 'm']
    .filter(Boolean)
    .join(' ');
}
function Trend({ points, now, hours }: { points: Point[]; now: number; hours: number }) {
  if (!points.length) return <small>—</small>;
  if (points.length === 1) return <small>First reading</small>;
  const segments = points
    .map(
      ([t, left], i) =>
        (i && t - points[i - 1][0] < 660000 ? 'L' : 'M') +
        (158 + ((t - now) * 156) / (hours * 3600000)) +
        ' ' +
        (35 - left * 0.32),
    )
    .join(' ');
  return (
    <svg width="160" height="38" role="img" aria-label={'Remaining quota over ' + hours + ' hours'}>
      <title>
        {stamp(points[0][0])} · {points[0][1]}% → {stamp(points.at(-1)![0])} · {points.at(-1)![1]}%
      </title>
      <path d="M2 19H158 M2 35H158" stroke="currentColor" opacity=".2" strokeDasharray="3 3" />
      <path d={segments} stroke="rgb(var(--brand-accent))" strokeWidth="2" fill="none" />
    </svg>
  );
}
export default function QuotaMonitor({
  notifications = false,
  accounts,
  quotas,
  hours,
  at,
  failed,
}: {
  notifications?: boolean;
  accounts: AccountNode[];
  quotas: Record<string, any>;
  hours: number;
  at: number;
  failed: boolean;
}) {
  const [forecast, setForecast] = useState<Record<string, Record<string, Forecast>>>({});
  const [history, setHistory] = useState<History>({});
  const [draft, setDraft] = useState<Preferences>();
  const [saved, setSaved] = useState<Preferences>();
  const [now, setNow] = useState(Date.now);
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState('reset');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    let live = true;
    setNow(Date.now());
    api<{ preferences: Preferences; history: History; forecasts: Record<string, Record<string, Forecast>> }>(
      '/api/providers/quota-monitor?hours=' + hours,
    )
      .then((data) => {
        if (!live) return;
        setHistory(data.history);
        setForecast(data.forecasts || {});
        setSaved(data.preferences);
        setDraft((old) => (!old || JSON.stringify(old) === JSON.stringify(saved) ? data.preferences : old));
        setError('');
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [hours, at]);
  async function save() {
    setBusy(true);
    try {
      const {preferences} = await api<{preferences:Preferences}>('/api/providers/quota-monitor?hours=1');
      const body = {...preferences};
      for (const key of Object.keys(draft!) as (keyof Preferences)[]) {
        if (JSON.stringify(saved?.[key]) === JSON.stringify(draft![key])) continue;
        if (JSON.stringify(saved?.[key]) !== JSON.stringify(preferences[key])) throw new Error('Settings changed. Reload before saving.');
        Object.assign(body,{[key]:draft![key]});
      }
      const p = await api<Preferences>('/api/providers/quota-monitor', { method: 'PUT', body });
      setSaved(p);
      setDraft(p);
      setNotice('Saved for your verified WhatsApp self-chat.');
    } catch (e: any) {
      setNotice('Could not save · ' + e.message);
    } finally {
      setBusy(false);
    }
  }
  function edit(k: keyof Preferences, v: number | boolean | string[]) {
    setDraft((p) => p && { ...p, [k]: v });
    setNotice('');
  }
  const rows = accounts
    .flatMap((a) => {
      const q = quotas[a.id] || {};
      const stale = failed || !q.ok || q.stale || now - q.at > 600000;
      const windows: any[] = q.windows?.length
        ? q.windows
        : [{ label: q.freellm ? 'Monthly tokens' : 'No reading', resetsAt: q.freellm?.resetsAt }];
      return windows.map((w) => ({
        a,
        q,
        w,
        stale,
        left: Number.isFinite(w.usedPct) ? Math.max(0, Math.floor(1000 - w.usedPct * 10) / 10) : null,
        reset: Date.parse(w.resetsAt) || Infinity,
        estimate: forecast[q.sharedWith || a.id]?.[w.key],
        points: history[q.sharedWith || a.id]?.[w.key] || [],
      }));
    })
    .filter(({ a, w }) =>
      (a.label + ' ' + a.id + ' ' + w.label).toLowerCase().includes(filter.trim().toLowerCase()),
    )
    .sort((a, b) =>
      sort === 'account'
        ? a.a.label.localeCompare(b.a.label)
        : Number(a.stale) - Number(b.stale) ||
          (sort === 'left' ? (a.left ?? 101) - (b.left ?? 101) : a.reset - b.reset),
    );
  const invalid =
    draft &&
    (draft.backgroundReserve < draft.reserve ||
      draft.low <= draft.critical ||
      (draft.quiet && draft.start === draft.end));
  return (
    <section className="qm">
      {notifications && error && <p role="alert">{error}</p>}
      {!notifications && <>
      <div className="qm-tools">
        <h2>Quota remaining</h2>
        <input
          type="text"
          aria-label="Filter accounts and windows"
          placeholder="Find account or window"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <select aria-label="Sort quota" value={sort} onChange={(e) => setSort(e.target.value)}>
          <option value="reset">Next reset</option>
          <option value="left">Lowest remaining</option>
          <option value="account">Account</option>
        </select>
      </div>
      {error && (
        <p className="badc" role="alert">
          History and preferences unavailable · {error}
        </p>
      )}
      <div className="qm-table">
        <table>
          <thead>
            <tr>
              <th>Account</th>
              <th>Window</th>
              <th>Remaining</th>
              <th>History · {hours === 24 ? '24 h' : '7 days'}</th>
              <th>Reset · IST</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ a, q, w, left, reset, points, stale, estimate }) => (
              <tr key={a.id + '/' + w.key}>
                <td>
                  {q.displayName || a.label}
                  <small>{q.sharedWith ? 'Shared with ' + q.sharedWith : q.plan}</small>
                </td>
                <td>{w.label}</td>
                <td>
                  {left === null ? (
                    q.freellm ? (
                      <>
                        {q.freellm.tokensUsed.toLocaleString()} used<small>No cap reported</small>
                      </>
                    ) : (
                      '—'
                    )
                  ) : (
                    <>
                      <b>{left}%</b>
                      <progress
                        max={100}
                        value={left}
                        className={
                          stale
                            ? 'stale'
                            : left <= (saved?.critical ?? 10)
                              ? 'critical'
                              : left <= (saved?.low ?? 25)
                                ? 'low'
                                : ''
                        }
                      />
                    </>
                  )}
                </td>
                <td>
                  <Trend points={points} now={now} hours={hours} />
                  {!stale && estimate && (
                    <small className={estimate.resetFirst ? '' : 'warnc'}>
                      {estimate.rate} pts/h ·{' '}
                      {estimate.resetFirst
                        ? 'Reset expected first'
                        : 'Empty around ' + stamp(estimate.eta) + ' IST'}
                    </small>
                  )}
                </td>
                <td>
                  {Number.isFinite(reset) ? (
                    <>
                      {stale ? 'Last reported' : countdown(reset - now)}
                      <small>{stamp(reset)}</small>
                    </>
                  ) : (
                    '—'
                  )}
                </td>
                <td>
                  {stale && q.at ? 'Stale' : a.status}
                  <small>{q.error || (q.at ? stamp(q.at) + ' IST' : '')}</small>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && <p>No matching accounts.</p>}
      </div>
      <small>
        Readings every 5 minutes · 30 days retained · Gaps indicate missing readings. History follows the selected
        model pool. Estimates use the latest uninterrupted decline over at least 15 minutes, up to 24 hours.
      </small>
      <a href="#studio/notifications">Manage WhatsApp notifications in Automation Studio</a>
      </>}
      {draft && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          {!notifications && <>
          <h2>Capacity and scheduling</h2>
          <fieldset disabled={busy}>
            <label>
              <input type="checkbox" checked={draft.balance} onChange={(e) => edit('balance', e.target.checked)} />
              Balance new WhatsApp tasks
            </label>
            {(
              [
                ['reserve', 'Interactive reserve %', 90],
                ['backgroundReserve', 'Scheduled reserve %', 95],
                ['delayMinutes', 'Maximum delay (min)', 180],
              ] as const
            ).map(([k, label, max]) => (
              <label key={k}>
                {label}
                <input
                  type="number"
                  required
                  min={0}
                  max={max}
                  value={Number.isNaN(draft[k]) ? '' : draft[k]}
                  onChange={(e) => edit(k, e.target.valueAsNumber)}
                />
              </label>
            ))}
          </fieldset>
          <small>
            Accounts below reserve move behind other choices. When every choice is constrained, scheduled tasks
            wait up to the maximum delay. Reminders and monitors stay on time.
          </small>
          <p className="qm-note">
            Optional account sharing · Select two or more accounts of the same provider to allow new non-private
            tasks to use them interchangeably. Leave unchecked to stay within configured routes.
          </p>
          <fieldset disabled={busy}>
            {accounts
              .filter((a) => ['codex', 'antigravity'].includes(quotas[a.id]?.kind))
              .map((a) => (
                <label key={a.id}>
                  <input
                    type="checkbox"
                    checked={draft.rotateAccounts.includes(a.id)}
                    onChange={(e) =>
                      edit(
                        'rotateAccounts',
                        e.target.checked
                          ? [...draft.rotateAccounts, a.id]
                          : draft.rotateAccounts.filter((id) => id !== a.id),
                      )
                    }
                  />
                  {quotas[a.id].displayName || a.label}
                </label>
              ))}
          </fieldset>
          </>}
          {notifications && <>
          <div className="qm-tools">
            <h2>WhatsApp alerts</h2>
            <small>Only your verified self-chat · All times in IST</small>
          </div>
          <fieldset disabled={busy}>
            {(
              [
                ['enabled', 'Enable alerts'],
                ['resets', '100% recovery'],
                ['warnings', 'Low, critical and empty'],
                ['daily', 'Daily report'],
                ['operations', 'Stalled tasks and recovery'],
                ['quiet', 'Quiet hours'],
              ] as const
            ).map(([k, label]) => (
              <label key={k}>
                <input type="checkbox" checked={draft[k]} onChange={(e) => edit(k, e.target.checked)} />
                {label}
              </label>
            ))}
          </fieldset>
          <fieldset disabled={busy}>
            <label>
              Stall warning (min)
              <input
                type="number"
                required
                min={5}
                max={180}
                value={draft.stallMinutes}
                onChange={(e) => edit('stallMinutes', e.target.valueAsNumber)}
              />
            </label>
            {(
              [
                ['low', 'Low %'],
                ['critical', 'Critical %'],
                ['reportHour', 'Report hour'],
                ['start', 'Quiet from'],
                ['end', 'Quiet until'],
              ] as const
            ).map(([k, label]) => {
              const pct = k === 'low' || k === 'critical';
              return (
                <label key={k}>
                  {label}
                  <input
                    type="number"
                    required
                    min={pct ? 1 : 0}
                    max={pct ? 99 : 23}
                    value={Number.isNaN(draft[k]) ? '' : draft[k]}
                    onChange={(e) => edit(k, e.target.valueAsNumber)}
                  />
                </label>
              );
            })}
          </fieldset>
          </>}
          <div className="qm-tools">
            <button
              className="btn primary"
              disabled={busy || invalid || JSON.stringify(saved) === JSON.stringify(draft)}
            >
              Save preferences
            </button>
            <span role="status">
              {invalid
                ? 'Scheduled reserve must cover interactive reserve. Low must exceed critical. Quiet hours need distinct start and end times.'
                : notice}
            </span>
          </div>
        </form>
      )}
    </section>
  );
}
