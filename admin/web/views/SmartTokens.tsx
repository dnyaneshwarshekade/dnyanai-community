'use client';
// Token habits and the bridge's token ledger, on the Smart model page.
// Every number carries a tag: "measured" (read from Claude's own transcript) or "est." (worked out, never observed). Hover a tag for how.
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api } from '@/lib/api';
import { ago, cx } from '@/lib/format';
import { usePoll } from '@/components/ui';
import { Segmented } from '@/components/Segmented';

const k = (n?: number | null) => (n == null ? '–' : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(Math.round(n)));
const usd = (n?: number | null) => (n == null ? '–' : n > 0 && n < 0.01 ? '<$0.01' : `$${n.toFixed(2)}`);
const family = (m = '') => (/opus/i.test(m) ? 'Opus' : /sonnet/i.test(m) ? 'Sonnet' : /haiku/i.test(m) ? 'Haiku' : m ? 'Other' : '–');
const sentOf = (a: any) => (a?.in || 0) + (a?.write || 0) + (a?.read || 0);

const HOW_MEASURED = 'Read from Claude’s own transcript of this conversation: the token counts Claude recorded on each API call, priced at list price. Free-pool calls count as $0.';
const HOW_SAVED = 'What the same work would have cost without the habits (the old conversation re-read on every call, the repeated rules, the usual model), minus what it did cost. The run without the habits never happened, so this is worked out, not measured.';

export function Tag({ basis, how }: { basis?: string; how?: string }) {
  const b = basis === 'measured' ? 'measured' : basis === 'est.' ? 'est.' : 'not recorded';
  return <span className={cx('tg', b === 'est.' && 'est', b === 'not recorded' && 'none')} title={how || (b === 'measured' ? HOW_MEASURED : b === 'est.' ? 'Worked out, not measured.' : 'No transcript was found for this call.')}>{b}</span>;
}

function Switch({ on, label, disabled, onChange }: { on: boolean; label: string; disabled?: boolean; onChange: (v: boolean) => void }) {
  return <button type="button" role="switch" aria-checked={on} aria-label={label} className="sw" disabled={disabled} onClick={() => onChange(!on)}><span /></button>;
}

// ---------- the switches ----------
export function Habits({ t, saving, save, advisorReady }: {
  t: any; saving: boolean; save: (patch: any, done: string) => void; advisorReady: boolean;
}) {
  const set = (patch: any, done: string) => save({ tokens: patch }, done);
  const idle = t.newSession.idleMinutes;
  const idleText = idle % 60 === 0 ? `${idle / 60} h` : `${idle} min`;
  const smartOnly = <span className="th-mode" title="Works in Smart and Save modes. Chats on Usual or a fixed model are not changed.">Smart only</span>;
  return <section className="th">
    <h3>Token habits <small>all off until you turn them on; the next task uses the change</small></h3>

    <div className="st-row">
      <div className="st-text"><strong>New conversation for a new task</strong>
        <p>Starts a fresh thread when you say “new task”, the topic clearly changes, or the chat was quiet for {idleText}.</p></div>
      <div className="th-ctl">
        <Segmented label="Quiet time before a new conversation" value={String(idle)} disabled={saving || !t.newSession.enabled}
          options={[['30', '30 min'], ['60', '1 h', 'Claude’s cache lasts 1 h, so after that the old conversation is paid for again'], ['120', '2 h']]}
          onChange={v => set({ newSession: { idleMinutes: Number(v) } }, `New conversation after ${v} min quiet`)} />
        <Switch on={t.newSession.enabled} label="New conversation for a new task" disabled={saving} onChange={v => set({ newSession: { enabled: v } }, v ? 'New conversation for a new task: on' : 'New conversation for a new task: off')} />
      </div>
    </div>

    <div className="st-row">
      <div className="st-text"><strong>Short handoff</strong>
        <p>When a task moves to a new conversation, I send a summary of the last few turns, not the whole old conversation.</p></div>
      <div className="th-ctl"><Switch on={t.handoff} label="Short handoff" disabled={saving} onChange={v => set({ handoff: v }, v ? 'Short handoff: on' : 'Short handoff: off')} /></div>
    </div>

    <div className="st-row">
      <div className="st-text"><strong>Leaner follow-ups{smartOnly}</strong>
        <p>On follow-ups in the same conversation (up to 5, within 6 h), I send “same rules as before” instead of repeating the rules.</p></div>
      <div className="th-ctl"><Switch on={t.leanPrompts} label="Leaner follow-ups" disabled={saving} onChange={v => set({ leanPrompts: v }, v ? 'Leaner follow-ups: on' : 'Leaner follow-ups: off')} /></div>
    </div>

    <div className="st-row">
      <div className="st-text"><strong>Compact before the cache runs out</strong>
        <p>A conversation over {Math.round(t.compact.minContext / 1000)}k tokens that sits quiet for {t.compact.idleMinutes} min gets a short local handoff. The next request starts a new thread with recent context when handoffs are enabled.</p></div>
      <div className="th-ctl"><Switch on={t.compact.warm} label="Compact before the cache runs out" disabled={saving} onChange={v => set({ compact: { warm: v } }, v ? 'Compact before the cache runs out: on' : 'Compact before the cache runs out: off')} /></div>
    </div>

    <div className="st-row">
      <div className="st-text"><strong>Sonnet with an Opus advisor{smartOnly}</strong>
        <p>Everyday tasks run on Sonnet, which asks Opus on the hard steps. This is experimental: if it fails, the task runs on plain Sonnet.</p>
        {t.advisor.enabled && !advisorReady && <p className="lg-warn">The advisor is not set up in T3 yet (no “{t.advisor.instance}” provider), so tasks use plain Sonnet.</p>}</div>
      <div className="th-ctl"><Switch on={t.advisor.enabled} label="Sonnet with an Opus advisor" disabled={saving} onChange={v => set({ advisor: { enabled: v } }, v ? 'Opus advisor: on' : 'Opus advisor: off')} /></div>
    </div>

    <div className="st-row">
      <div className="st-text"><strong>Free pool: fresh per task</strong>
        <p>A new task on the free pool gets a new conversation with a summary and the last {t.freellm.lastTurns} turns. A measured context of {k(t.freellm.maxRequestTokens)} tokens also starts a new thread on the next request.</p></div>
      <div className="th-ctl">
        <Segmented label="Most history in one free-pool request" value={String(t.freellm.maxRequestTokens)} disabled={saving}
          options={[['16000', '16k'], ['24000', '24k'], ['32000', '32k']].map(([v, l]) => [v, l, `At most ${l} tokens of history in one free-pool request`] as [string, string, string])}
          onChange={v => set({ freellm: { maxRequestTokens: Number(v) } }, `Free-pool cap: ${k(Number(v))} tokens`)} />
        <Switch on={t.freellm.freshPerTask} label="Free pool: fresh per task" disabled={saving} onChange={v => set({ freellm: { freshPerTask: v } }, v ? 'Free pool fresh per task: on' : 'Free pool fresh per task: off')} />
      </div>
    </div>
    <p className="st-note">On WhatsApp: <b>dnyan model idle 60</b>, <b>dnyan model lean on</b>, <b>dnyan model compact warm on</b>, <b>dnyan usage</b>.</p>
  </section>;
}

// ---------- the ledger ----------
const ACTION: Record<string, string> = { new: 'New conversation', continue: 'Same conversation', compact: 'Compacted', fork: 'Forked' };
const PERIODS: [string, string][] = [['today', 'Today'], ['7d', '7 days'], ['14d', '14 days']];

function Trace({ r }: { r: any }) {
  const a = r.actual;
  const measured = a?.basis === 'measured';
  return <dl className="lg-trace">
    <dt>When</dt><dd>{new Date(r.ts).toLocaleString()} · {r.project}{r.chatName ? ` · ${r.chatName}` : ''}</dd>
    <dt>Why</dt><dd>{[r.trigger && `trigger: ${r.trigger}`, r.tier && `${r.tier} task`, r.mode && `${r.mode} mode`, r.monitor && 'monitor check'].filter(Boolean).join(' · ')}{r.reason ? `. ${r.reason}` : ''}</dd>
    <dt>Model</dt><dd>{r.model}{r.effort ? ` · thinking ${r.effort}` : ''}{r.provider ? ` · via ${r.provider}` : ''}{r.usual && r.usual !== r.model ? ` · usually ${r.usual}` : ''}</dd>
    <dt>History sent</dt><dd>{r.history ? <>{k(r.history.tokens)} tokens: {r.history.what}<Tag basis={r.history.basis} how={r.history.basis === 'est.' ? 'Counted from the text sent (about 3.6 characters a token), not from Claude.' : undefined} /></> : '–'}</dd>
    <dt>Rules</dt><dd>{r.lean ? 'A short reminder instead of the full rules' : 'The full rules'}</dd>
    <dt>Used</dt><dd>{measured
      ? <>in {k(a.in)} · cache write {k(a.write)} · cache read {k(a.read)} · out {k(a.out)} · {a.calls} call{a.calls === 1 ? '' : 's'} · {r.free ? '$0 (free pool)' : usd(a.usd)}<Tag basis="measured" /></>
      : <>{a?.why || (r.status ? r.status : 'still running')}<Tag basis={a ? 'not recorded' : 'not recorded'} how={a?.why || 'The run has not finished, or no transcript was found.'} /></>}</dd>
    {measured && <><dt>Context</dt><dd>{k(a.contextLast)} after the last call · start-up {k(a.startup)}<Tag basis="measured" how="Start-up is what the first call sent before your message: CLAUDE.md, rules and tool definitions. Context is the size of the conversation Claude re-reads on the next call." /></dd></>}
    {measured && a.mcpLoaded?.length > 0 && <><dt>MCP</dt><dd>{a.mcpUsed?.length || 0} of {a.mcpLoaded.length} servers used{a.mcpUsed?.length ? ` (${a.mcpUsed.join(', ')})` : ''}<Tag basis="measured" how="Servers whose tools were offered on this call, and those a tool was actually called from. Their tools are deferred, so unused ones cost about 127 tokens a call in all (measured)." /></dd></>}
    <dt>Without habits</dt><dd>{r.baseline ? <>{k(r.baseline.tokens)} sent · {usd(r.baseline.usd)}<Tag basis="est." how={r.baseline.how} /></> : 'No habit applied, so nothing to compare.'}</dd>
    {r.baseline && <><dt>Saved</dt><dd>{k(r.saved?.tokens)} tokens · {usd(r.saved?.usd)}<Tag basis="est." how={HOW_SAVED} /></dd></>}
    {r.compaction && <><dt>Compaction</dt><dd>{k(r.compaction.pre)} → {k(r.compaction.post)} tokens<Tag basis="measured" how="Claude’s own before and after counts for the compaction." /></dd></>}
    <dt>Fallbacks</dt><dd className={cx(r.fallbacks?.length && 'lg-warn')}>{r.fallbacks?.length ? r.fallbacks.join('; ') : 'None'}</dd>
  </dl>;
}

function Calls({ rows, fallback }: { rows: any[]; fallback: ReactNode }) {
  const [open, setOpen] = useState<string | null>(null);
  if (!rows.length) return <>{fallback}</>;
  return <ul className="ac">
    {rows.map(r => {
      const a = r.actual, measured = a?.basis === 'measured';
      const saved = r.baseline && ((r.saved?.tokens || 0) > 0 || (r.saved?.usd || 0) > 0);
      return <li key={r.id} className="lg-row">
        <button type="button" className="px-row-btn" aria-expanded={open === r.id} onClick={() => setOpen(open === r.id ? null : r.id)}>
          <span className="lg-main">
            <span className="ac-task" title={r.task}>{r.task || r.reason || ACTION[r.action]}</span>
            <span className="ac-why">{ACTION[r.action] || r.action} · {r.reason || r.trigger || '–'}{r.fallbacks?.length ? <span className="lg-warn"> · fell back</span> : null}</span>
          </span>
          <span className="ac-meta">
            <b>{family(r.model)}{r.effort ? ` · ${r.effort}` : ''}</b>
            <small>{measured ? <>{k(sentOf(a))} sent{r.baseline ? ` of ~${k(r.baseline.tokens)}` : ''}<Tag basis="measured" /></> : <>not recorded<Tag basis="not recorded" how={a?.why} /></>}</small>
            {saved && <small>saved {usd(r.saved.usd)}<Tag basis="est." how={`${HOW_SAVED} This call: ${r.baseline.how}.`} /></small>}
            <small>{r.project} · {ago(r.ts)}</small>
          </span>
        </button>
        {open === r.id && <Trace r={r} />}
      </li>;
    })}
  </ul>;
}

function Threads({ d }: { d: any }) {
  const threads: any[] = d.summary.threads;
  const names = new Map<string, any>(d.rows.map((r: any) => [r.threadId, r]));
  if (!threads.length) return <p className="st-note">No measured conversations in this period yet.</p>;
  return <>
    <ul className="ac">
      {threads.map(t => {
        const last = names.get(t.threadId);
        const unused = (t.mcpLoaded || []).filter((s: string) => !(t.mcpUsed || []).includes(s));
        return <li key={t.threadId}>
          <div>
            <span className="ac-task" title={last?.task}>{t.project}{last?.chatName ? ` · ${last.chatName}` : ''}</span>
            <span className="ac-why">{t.turns} task{t.turns === 1 ? '' : 's'} · {k(t.tokens)} tokens · {usd(t.usd)}<Tag basis="measured" />
              {t.savedTokens > 0 && <> · saved {k(t.savedTokens)}<Tag basis="est." how={HOW_SAVED} /></>}</span>
          </div>
          <span className="ac-meta">
            <b className={cx(t.context > 120_000 && 'warn')} title="The conversation Claude re-reads on every call (measured, after the last call)">{k(t.context)} context</b>
            <small title="Start-up: CLAUDE.md, rules and tool definitions sent on the first call (measured). MCP: servers used of those loaded.">start-up {k(t.startup)}{t.mcpLoaded ? ` · MCP ${(t.mcpUsed || []).length}/${t.mcpLoaded.length}` : ''}{unused.length >= 3 ? ' unused' : ''}</small>
          </span>
        </li>;
      })}
    </ul>
    {d.claudeMd?.length > 0 && <p className="st-note">CLAUDE.md read: {d.claudeMd.map((f: any, i: number) => <span key={f.file} className={cx(f.lines > 200 && 'lg-warn')} title={f.file}>{i ? ', ' : ''}{f.file.split('/').slice(-2).join('/')} ({f.lines} lines)</span>)}<Tag basis="measured" how="Line counts of the CLAUDE.md files these conversations load. Over 200 lines is worth trimming." /></p>}
  </>;
}

export function Ledger({ week, fallback }: { week: ReactNode; fallback: ReactNode }) {
  const [view, setView] = useState('calls');
  const [period, setPeriod] = useState('today');
  const [d, setD] = useState<any>(null);
  const [err, setErr] = useState('');
  const load = useCallback(async () => {
    try { setD(await api(`/api/smart/ledger?period=${period}`)); setErr(''); } catch (e: any) { setErr(e.message); }
  }, [period]);
  useEffect(() => { load(); }, [load]);
  usePoll(load, 20_000, view !== 'week');

  const s = d?.summary;
  const models = s ? Object.entries(s.measured.models as Record<string, number>).reduce((m, [id, n]) => ({ ...m, [family(id)]: (m[family(id)] || 0) + n }), {} as Record<string, number>) : {};
  const total = Object.values(models).reduce((a, b) => a + b, 0);
  const share = Object.entries(models).sort((a, b) => b[1] - a[1]).map(([f, n]) => `${f} ${Math.round((n / total) * 100) || '<1'}%`).join(' · ');

  const bar = <div className="lg-bar">
    <Segmented label="What to show" value={view} onChange={setView}
      options={[['calls', 'Calls', 'One row per routing decision, newest first'], ['threads', 'Conversations', 'Per conversation: context, start-up, MCP'], ['week', 'Claude 7 days', 'All Claude use on this server, from the T3 app too']]} />
    {view !== 'week' && <Segmented label="Period" value={period} onChange={setPeriod} options={PERIODS} />}
  </div>;

  if (view === 'week') return <>
    <section className="lg-head"><h3>Tokens <small>bridge ledger and Claude use</small></h3>{bar}</section>
    {week}
  </>;

  return <>
    <section className="lg-head">
      <h3>Tokens <small>per WhatsApp task, from the bridge’s ledger</small></h3>
      {bar}
      {err ? <p className="lg-warn">Could not load the ledger: {err}</p> : !s ? <p className="st-note">Loading…</p> : <>
        <dl className="lg-tot">
          <dt>Used</dt><dd>{k(s.measured.tokens)} tokens · {usd(s.measured.usd)} · {s.measured.calls} API call{s.measured.calls === 1 ? '' : 's'}<Tag basis="measured" /></dd>
          <dt>Without habits</dt><dd>{k(s.est.baselineTokens)} tokens · {usd(s.est.baselineUsd)}<Tag basis="est." how={HOW_SAVED} /></dd>
          <dt>Saved</dt><dd>{k(s.est.savedTokens)} tokens · {usd(s.est.savedUsd)}<Tag basis="est." how={HOW_SAVED} /></dd>
          <dt>Model share</dt><dd>{share || '–'}{share && <Tag basis="measured" how="Share of tokens by model, from the transcripts." />}</dd>
        </dl>
        {s.notRecorded > 0 && <p className="lg-warn small">{s.notRecorded} of {s.rows} tasks have no measured usage yet (still running, or no transcript found). They are left out of the totals.</p>}
        {d.hints?.length > 0 && <ul className="lg-hints">{d.hints.map((h: string) => <li key={h}>{h}</li>)}</ul>}
      </>}
    </section>
    <section className="sm-recent">
      {d && (view === 'calls' ? <Calls rows={d.rows} fallback={fallback} /> : <Threads d={d} />)}
    </section>
  </>;
}
