'use client';
// Dnyan in the sidebar: a mood badge that follows the system, speech bubbles on events, and a "Talk to Dnyan"
// panel that answers from live data (no AI call, nothing sent anywhere). The only action is the existing Stop.
import { useCallback, useEffect, useRef, useState } from 'react';
import { X, Send, Square } from 'lucide-react';
import { api } from '@/lib/api';
import { ago, bytes, chatName, cx } from '@/lib/format';
import { quotaSummary } from '@/lib/insights';
import { useUi } from './ui';
import Avatar3D from './Avatar3D';
import type { Tab } from './admin';

type Mood = { emotion: string; face: string; reason: string; tone: string };
const FACE: Record<string, string> = { sad: '😢', surprised: '😮', worried: '😟', sleepy: '😴', happy: '😊', focused: '🧐', neutral: '🙂' };
const FAIL = new Set(['failed', 'error', 'interrupted']);

/** Mood from bridge state + quota. Most urgent first. */
export function dnyanMood(state: any, quotaPct: number | null): Mood {
  const b = state?.bridge || {};
  const now = Date.now();
  const hist: any[] = b.history || [];
  const busy = (b.pending?.length || 0);
  const m = (emotion: string, reason: string, tone = ''): Mood => ({ emotion, face: FACE[emotion], reason, tone });
  if (!state || b.error) return m('worried', b.error ? 'I cannot reach the bridge' : 'Connecting…', 'bad');
  if (b.wacliDownSince) return m('sad', 'WhatsApp sync is down', 'bad');
  if (b.questions?.length) return m('surprised', `${b.questions.length} question(s) waiting for you`, 'warn');
  const recentFail = hist.filter(h => FAIL.has(h.status) && now - h.at < 15 * 60_000);
  if (recentFail.length) return m('worried', `${recentFail.length} task(s) failed in the last 15 min`, 'bad');
  if (state.findings?.crit) return m('worried', `${state.findings.crit} critical Autopilot finding(s)`, 'bad');
  if (quotaPct != null && quotaPct < 10) return m('sleepy', `AI quota nearly used up (${quotaPct}% left)`, 'warn');
  if (hist.some(h => h.status === 'completed' && now - h.at < 10 * 60_000)) return m('happy', busy ? `${busy} running, just finished one` : 'Just finished a task', 'ok');
  if (busy) return m('focused', `${busy} task(s) running`, '');
  return m('neutral', 'All quiet', 'ok');
}

type Intent = 'doing' | 'queue' | 'server' | 'quota' | 'failures' | 'help';
const CHIPS: [Intent, string][] = [['doing', 'What are you doing?'], ['queue', "What's queued?"], ['server', 'Server health'], ['quota', 'Quota left'], ['failures', 'Anything failing?']];
const intentOf = (q: string): Intent => /doing|work|busy|running|task/i.test(q) ? 'doing' : /queue|wait|pending|next/i.test(q) ? 'queue'
  : /server|cpu|ram|memory|disk|health|load/i.test(q) ? 'server' : /quota|limit|token|credit|usage/i.test(q) ? 'quota' : /fail|error|wrong|broke|issue/i.test(q) ? 'failures' : 'help';

export default function DnyanPresence({ state, busy, go }: { state: any; busy: number; go: (t: Tab) => void }) {
  const { confirm, act } = useUi();
  const [quota, setQuota] = useState<ReturnType<typeof quotaSummary>>(null);
  const [open, setOpen] = useState(false);
  const [bubble, setBubble] = useState<{ text: string; tone: string; at: number } | null>(null);
  const [answer, setAnswer] = useState<{ q: string; intent: Intent; data?: any } | null>(null);
  const [text, setText] = useState('');
  const seen = useRef<{ at: number; questions: number } | null>(null);

  useEffect(() => {
    const f = () => api('/api/providers/quotas').then(q => setQuota(quotaSummary(q))).catch(() => {});
    f(); const id = setInterval(f, 300_000); return () => clearInterval(id);
  }, []);
  const mood = dnyanMood(state, quota?.pct ?? null);

  // speech bubbles on new events (not on first load)
  useEffect(() => {
    const b = state?.bridge; if (!b || b.error) return;
    const lastAt = Math.max(0, ...(b.history || []).map((h: any) => h.at));
    const qn = b.questions?.length || 0;
    const prev = seen.current; seen.current = { at: lastAt, questions: qn };
    if (!prev) return;
    const fresh = (b.history || []).filter((h: any) => h.at > prev.at);
    const last = fresh[fresh.length - 1];
    if (qn > prev.questions) setBubble({ text: `❓ ${chatName(b.questions[qn - 1]?.chat, b) || 'Someone'} needs your answer`, tone: 'warn', at: Date.now() });
    else if (last) setBubble({ text: FAIL.has(last.status) ? `❌ Failed: ${String(last.task || '').slice(0, 60)}` : last.status === 'plan' ? `📝 Plan ready: ${String(last.task || '').slice(0, 60)}` : `✅ Done: ${String(last.task || '').slice(0, 60)}`, tone: FAIL.has(last.status) ? 'bad' : 'ok', at: Date.now() });
  }, [state]);
  useEffect(() => { if (!open) return; const k = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false); addEventListener('keydown', k); return () => removeEventListener('keydown', k); }, [open]);
  useEffect(() => { if (!bubble) return; const id = setTimeout(() => setBubble(null), 6500); return () => clearTimeout(id); }, [bubble]);

  const ask = useCallback(async (q: string, intent = intentOf(q)) => {
    setAnswer({ q, intent });
    if (intent === 'server') api('/api/sysmon').then(d => setAnswer(a => a && a.q === q ? { ...a, data: d } : a)).catch(() => {});
  }, []);

  const b = state?.bridge || {};
  const runs = [...(b.pending || []).map((x: any) => ({ ...x, kind: 'T3' }))];
  const queued = Object.entries((b.queuedByChat || {}) as Record<string, number>);
  const fails = (b.history || []).filter((h: any) => FAIL.has(h.status) && Date.now() - h.at < 86400_000).slice(-6).reverse();

  const body = () => {
    if (!answer) return <p className="muted small">Ask me something, or pick a question.</p>;
    switch (answer.intent) {
      case 'doing': return runs.length ? (
        <ul className="dp-list">{runs.map((r: any, i: number) => (
          <li key={i}><div><strong>{r.kind}</strong> · {chatName(r.chat, b)} · {r.who || '?'} <span className="muted">{ago(r.since)}</span><div className="small clamp">{r.task}</div></div>
            <button className="btn danger small icon" title="Stop" onClick={async () => {
              if (!(await confirm('Stop this work?', `Stops everything running or queued for "${chatName(r.chat, b)}".`, 'Stop', true))) return;
              await act(() => api('/api/stop', { method: 'POST', body: { chat: r.chat } }), 'Stop requested');
            }}><Square size={12} /></button></li>
        ))}</ul>) : <p>Nothing running. I&apos;m free: send &quot;dnyan …&quot; on WhatsApp.</p>;
      case 'queue': return queued.length ? <ul className="dp-list">{queued.map(([c, n]) => <li key={c}>{chatName(c, b)} · {n} request(s)</li>)}</ul> : <p>The queue is empty.</p>;
      case 'server': {
        const d = answer.data; if (!d) return <p className="muted">Checking…</p>;
        const root = d.disks?.[0]; const mem = d.mem ? Math.round((100 * d.mem.used) / d.mem.total) : null;
        return <p><strong>{d.host}</strong>: CPU {d.now?.cpu?.toFixed(0) ?? '–'}%, RAM {mem ?? '–'}% ({bytes(d.mem?.used)} of {bytes(d.mem?.total)}), disk {root?.pct?.toFixed(0) ?? '–'}% ({bytes(root?.free)} free), load {d.load?.[0]?.toFixed(2)}.
          {root?.pct >= 85 ? ' ⚠️ Disk is getting full.' : ''} <button className="linkish" onClick={() => { go('live'); setOpen(false); }}>Open Live →</button></p>;
      }
      case 'quota': return quota ? <p>Lowest is <strong>{quota.pct}%</strong> left. {quota.label}. <button className="linkish" onClick={() => { go('providers'); setOpen(false); }}>Providers →</button></p> : <p className="muted">Quota not loaded yet.</p>;
      case 'failures': return fails.length ? <ul className="dp-list">{fails.map((h: any, i: number) => <li key={i}><div><strong>{h.status}</strong> · {chatName(h.chat, b)} <span className="muted">{ago(h.at)}</span><div className="small clamp">{h.task}</div></div></li>)}</ul> : <p>No failures in the last 24 h. 🎉</p>;
      default: return <p>I can tell you what I&apos;m doing, what&apos;s queued, server health, quota left and recent failures.</p>;
    }
  };

  return (
    <span className="dp">
      <button className="dp-av" onClick={() => setOpen(o => !o)} title={`Dnyan AI · ${mood.reason} · click to talk`} aria-label={`Talk to Dnyan AI. Mood: ${mood.reason}`}>
        <Avatar3D size={32} tilt live={busy > 0} title={`Dnyan AI · ${mood.reason}`} />
        <span className={cx('dp-mood', mood.tone && 'tone-' + mood.tone)} aria-hidden>{mood.face}</span>
      </button>
      {bubble && !open && <span key={bubble.at} className={cx('dp-bubble', 'tone-' + bubble.tone)} role="status" onClick={() => setBubble(null)}>{bubble.text}</span>}
      {open && (
        <div className="dp-panel" role="dialog" aria-label="Talk to Dnyan">
          <header><span className="dp-face">{mood.face}</span><div><strong>Dnyan AI</strong><div className="muted small">{mood.reason}</div></div>
            <button className="btn ghost small icon" onClick={() => setOpen(false)} aria-label="Close"><X size={14} /></button></header>
          <div className="dp-chips">{CHIPS.map(([k, l]) => <button key={k} className={cx('lab-chip', answer?.intent === k && 'on')} onClick={() => ask(l, k)}>{l}</button>)}</div>
          <div className="dp-answer">{answer && <div className="dp-q">“{answer.q}”</div>}{body()}</div>
          <form className="dp-input" onSubmit={e => { e.preventDefault(); if (text.trim()) { ask(text.trim()); setText(''); } }}>
            <input value={text} onChange={e => setText(e.target.value)} placeholder="Ask Dnyan… (answers from live data)" aria-label="Ask Dnyan" />
            <button className="btn small primary icon" aria-label="Ask"><Send size={13} /></button>
          </form>
        </div>
      )}
    </span>
  );
}
