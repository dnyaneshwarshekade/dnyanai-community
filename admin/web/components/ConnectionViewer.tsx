'use client';
// Connection viewer: shows what an agent saw or did for one action (browser page, terminal output, AWS call,
// web results, file, MCP call, question, sub-agent). Data comes from /api/agents/item (read-only, redacted);
// screenshots from /api/agents/shot by item id. Sensitive pages (cloud consoles, API-key dashboards…) stay hidden until
// revealed: screenshot, page text, console and network. Every reveal is audited server-side.
// See docs/connection-viewer-poc-poa.md
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronLeft, ChevronRight, X, Globe, Terminal, Cloud, FileText, Plug, MessageCircleQuestion, Sparkles, EyeOff, ImageOff, ShieldAlert, ExternalLink, AlignLeft,
} from 'lucide-react';
import { isRiskTarget } from '@/lib/insights';
import { api } from '@/lib/api';
import { ago, cx, fmtTime } from '@/lib/format';
import { Empty, Pill } from '@/components/ui';

export type ViewItem = { id: string; label?: string; verb?: string; at?: string; agent?: string; shot?: boolean; sensitive?: boolean; url?: string; viewable?: boolean };

const ICON: Record<string, any> = { browser: Globe, terminal: Terminal, aws: Cloud, web: Globe, file: FileText, mcp: Plug, ask: MessageCircleQuestion, agent: Sparkles, text: AlignLeft };
const safeHref = (u: string) => (/^https?:\/\//i.test(u || '') ? u : undefined);
const dur = (ms: number | null) => (ms == null || ms < 0 ? '' : ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);
const shotSrc = (id: string, reveal = false) => `/api/agents/shot?id=${encodeURIComponent(id)}${reveal ? '&reveal=1' : ''}`;

/** A browser screenshot. Sensitive (AWS console) shots need an explicit click; `thumb` never reveals by itself. */
export function Shot({ id, sensitive, alt, className, thumb, revealed, onReveal }: { id: string; sensitive?: boolean; alt?: string; className?: string; thumb?: boolean; revealed?: boolean; onReveal?: () => void }) {
  const [own, setReveal] = useState(false);
  const reveal = own || !!revealed;
  const [failed, setFailed] = useState(false);
  useEffect(() => { setReveal(false); setFailed(false); }, [id]);
  if (sensitive && !reveal) {
    if (thumb) return <div className={cx('cv-shot cv-hidden', className)} title="Sensitive page, hidden"><EyeOff size={14} /></div>;
    return (
      <button type="button" className={cx('cv-shot cv-hidden', className)} onClick={e => { e.stopPropagation(); if (onReveal) onReveal(); else setReveal(true); }}>
        <EyeOff size={20} /><span><strong>Sensitive page hidden</strong><small>Click to reveal. Each reveal is written to the audit log.</small></span>
      </button>
    );
  }
  if (failed) return <div className={cx('cv-shot cv-gone', className)}><ImageOff size={thumb ? 14 : 18} />{!thumb && <span>Screenshot no longer available</span>}</div>;
  return <img className={cx('cv-shot', className)} src={shotSrc(id, reveal)} alt={alt || ''} loading="lazy" onError={() => setFailed(true)} />;
}

function Json({ v, max = 60_000 }: { v: any; max?: number }) {
  const s = useMemo(() => { const t = typeof v === 'string' ? v : JSON.stringify(v, null, 2); return t && t.length > max ? t.slice(0, max) + '\n…' : t; }, [v, max]);
  return <pre className="cv-pre">{s || '(empty)'}</pre>;
}

/** Arrays of flat objects become tables; anything else is shown as JSON. */
function Result({ v }: { v: any }) {
  const tableOf = (rows: any[]) => {
    const flat = rows.length > 0 && rows.every(r => r && typeof r === 'object' && !Array.isArray(r));
    const tuples = rows.length > 0 && rows.every(r => Array.isArray(r));
    if (!flat && !tuples) return null;
    const cols = flat ? [...new Set(rows.slice(0, 50).flatMap(r => Object.keys(r)))].slice(0, 10) : rows[0].map((_: any, i: number) => `#${i + 1}`);
    const cell = (x: any) => (x == null ? '' : typeof x === 'object' ? JSON.stringify(x) : String(x));
    return (
      <div className="table-wrap cv-table"><table className="data"><thead><tr>{cols.map((c: string) => <th key={c}>{c}</th>)}</tr></thead>
        <tbody>{rows.slice(0, 200).map((r, i) => <tr key={i}>{cols.map((c: string, j: number) => <td key={c}>{cell(flat ? r[c] : r[j])}</td>)}</tr>)}</tbody></table>
        {rows.length > 200 && <p className="muted small">Showing 200 of {rows.length} rows.</p>}
      </div>
    );
  };
  if (v == null) return <p className="muted small m-0">No result.</p>;
  if (Array.isArray(v)) return tableOf(v) || <Json v={v} />;
  if (typeof v === 'object') {
    const parts = Object.entries(v);
    const tables = parts.filter(([, x]) => Array.isArray(x) && tableOf(x as any[]));
    if (tables.length) {
      const rest = Object.fromEntries(parts.filter(([, x]) => !(Array.isArray(x) && tableOf(x as any[]))));
      return <>{Object.keys(rest).length > 0 && <Json v={rest} />}{tables.map(([k, x]) => <div key={k}><h5 className="cv-h">{k} <span className="muted">· {(x as any[]).length}</span></h5>{tableOf(x as any[])}</div>)}</>;
    }
  }
  return <Json v={v} />;
}

function Section({ title, children, right }: { title: string; children: ReactNode; right?: ReactNode }) {
  return <section className="cv-sec"><h5 className="cv-h">{title}{right && <span className="cv-h-r">{right}</span>}</h5>{children}</section>;
}

function BrowserView({ d, onReveal }: { d: any; onReveal: () => void }) {
  const tabs = [
    ['text', 'Page text', d.visibleText ? 1 : 0], ['console', 'Console', d.console.length], ['network', 'Network', d.network.length], ['result', 'Result', d.value ? 1 : 0],
  ].filter(t => t[2]) as [string, string, number][];
  const [tab, setTab] = useState(tabs[0]?.[0] || '');
  useEffect(() => { setTab(tabs[0]?.[0] || ''); }, [d.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const inputs = d.input && typeof d.input === 'object' ? Object.entries(d.input).filter(([k]) => k !== 'url') : [];
  return <>
    <div className="cv-urlbar">
      <Globe size={14} />
      <span className="cv-url" title={d.url}>{d.url || 'No page address recorded'}</span>
      {safeHref(d.url) && !/^https?:\/\/(localhost|127\.)/.test(d.url) && <a className="btn ghost small icon" href={safeHref(d.url)} target="_blank" rel="noopener noreferrer" aria-label="Open page in a new tab"><ExternalLink size={13} /></a>}
    </div>
    {(d.title || d.viewport) && <p className="cv-sub">{d.title}{d.viewport ? ` · ${d.viewport.width}×${d.viewport.height}` : ''}</p>}
    {d.hasImage ? <Shot id={d.id} sensitive={d.sensitive} revealed={d.revealed} onReveal={onReveal} alt={d.title || d.url} className="cv-page" />
      : <p className="cv-note">No screenshot for this step. The agent ran <code>{d.action}</code>; the page it acted on is shown above.</p>}
    {d.withheld && !d.hasImage && <button type="button" className="cv-shot cv-hidden cv-withheld" onClick={onReveal}>
      <EyeOff size={18} /><span><strong>Page text, console and network hidden</strong><small>This is a sensitive site. Click to reveal. Each reveal is written to the audit log.</small></span>
    </button>}
    {d.withheld && d.hasImage && <p className="cv-note">Page text, console and network are hidden for this sensitive site. Reveal the screenshot to show them too.</p>}
    {inputs.length > 0 && <dl className="cv-kv">{inputs.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{typeof v === 'object' ? JSON.stringify(v) : String(v)}</dd></div>)}</dl>}
    {tabs.length > 0 && <div className="seg cv-tabs" role="tablist">{tabs.map(([k, l, n]) => <button key={k} role="tab" aria-selected={tab === k} className={cx(tab === k && 'on')} onClick={() => setTab(k)}>{l}{k === 'console' || k === 'network' ? ` · ${n}` : ''}</button>)}</div>}
    {tab === 'text' && <pre className="cv-pre cv-text">{d.visibleText}</pre>}
    {tab === 'console' && <ul className="cv-lines">{d.console.map((c: any, i: number) => <li key={i} className={'lv-' + c.level}><span className="muted">{c.level}</span> {c.text}</li>)}</ul>}
    {tab === 'network' && <ul className="cv-lines">{d.network.map((n: any, i: number) => <li key={i} className={cx(n.failed || n.status >= 400 ? 'lv-error' : '')}><span className="muted">{n.method} {n.status ?? '…'}</span> {n.url}</li>)}</ul>}
    {tab === 'result' && <pre className="cv-pre">{d.value}</pre>}
  </>;
}

function TerminalView({ d }: { d: any }) {
  return <pre className="cv-term"><span className="cv-prompt">$ </span>{d.command}{'\n\n'}{d.output || (d.status === 'completed' ? '(no output)' : '(running…)')}</pre>;
}

function AwsView({ d }: { d: any }) {
  return <>
    {(d.sensitive || isRiskTarget({ label: d.profile })) && <p className="tcard-risk"><ShieldAlert size={13} /> Restricted account. Read-only unless the owner confirms a specific change.</p>}
    {d.apiCalls.length > 0 && <Section title="APIs called">
      <div className="table-wrap cv-table"><table className="data"><thead><tr><th>Service</th><th>Operation</th><th>Status</th><th>Items</th></tr></thead>
        <tbody>{d.apiCalls.map((c: any, i: number) => <tr key={i}><td>{c.service}</td><td><code>{c.operation}</code></td><td>{c.status}</td><td>{c.items ? Object.entries(c.items).map(([k, n]) => `${k}: ${n}`).join(', ') : ''}</td></tr>)}</tbody></table></div>
    </Section>}
    <Section title="Result"><Result v={d.result} /></Section>
    {d.stdout && <Section title="Printed output"><pre className="cv-pre">{d.stdout}</pre></Section>}
    {d.error && <Section title="Error"><pre className="cv-pre cv-err">{d.error}</pre></Section>}
    {d.code && <details className="cv-sec"><summary>Script</summary><pre className="cv-pre">{d.code}</pre></details>}
    {d.docs && <Section title="Request"><Json v={d.docs} /></Section>}
  </>;
}

function WebView({ d }: { d: any }) {
  return <>
    {d.queries.length > 0 && <p className="cv-sub">{d.queries.join(' · ')}</p>}
    {d.results.length ? <ul className="cv-results">{d.results.map((r: any, i: number) => (
      <li key={i}>
        {safeHref(r.url) ? <a href={safeHref(r.url)} target="_blank" rel="noopener noreferrer">{r.title || r.url}</a> : <strong>{r.title || r.url}</strong>}
        {r.title && <span className="cv-url muted">{r.url}</span>}
        {r.snippet && <p>{r.snippet}</p>}
      </li>
    ))}</ul> : <p className="muted small">No results recorded.</p>}
  </>;
}

function FileView({ d }: { d: any }) {
  return <>
    <p className="cv-sub"><code>{d.path}</code>{d.range ? ` · lines ${d.range.from}–${d.range.to ?? '…'}` : ''}</p>
    {d.change ? <p className="cv-note">The agent changed this file. T3 keeps only the file name, not the edit itself.</p>
      : <pre className="cv-pre cv-file">{d.content || '(empty)'}</pre>}
  </>;
}

function AskView({ d }: { d: any }) {
  if (d.secret) return <dl className="cv-kv"><div><dt>Asked for</dt><dd>{d.secret.label}</dd></div><div><dt>Why</dt><dd>{d.secret.reason}</dd></div><div><dt>Status</dt><dd>{d.secret.status || '-'}</dd></div><div><dt>Value</dt><dd className="muted">Never stored or shown</dd></div></dl>;
  return <>
    {(d.questions || []).map((q: any, i: number) => (
      <div key={i} className="ask-q"><strong>{q.question}</strong>{q.options?.length > 0 && <div className="ask-opts">{q.options.map((o: any, j: number) => <span key={j} className="ask-opt">{j + 1}. {o.label || o}</span>)}</div>}</div>
    ))}
    {d.answer != null && <Section title="Answer"><Json v={d.answer} /></Section>}
  </>;
}

function Body({ d, onReveal }: { d: any; onReveal: () => void }) {
  switch (d.viewer) {
    case 'browser': return <BrowserView d={d} onReveal={onReveal} />;
    case 'terminal': return <TerminalView d={d} />;
    case 'aws': return <AwsView d={d} />;
    case 'web': return <WebView d={d} />;
    case 'file': return <FileView d={d} />;
    case 'ask': return <AskView d={d} />;
    case 'agent': return <><Section title="Task"><pre className="cv-pre">{d.prompt}</pre></Section><Section title="Result"><pre className="cv-pre">{d.result || '(still working)'}</pre></Section></>;
    case 'mcp': return <><Section title="Request"><Json v={d.input} /></Section><Section title="Response">{d.output != null ? <Result v={d.output} /> : <pre className="cv-pre">{d.outputText || '(empty)'}</pre>}</Section></>;
    default: return <pre className="cv-pre">{d.text}</pre>;
  }
}

/** Drawer over the page. `items` are newest first; ← goes back in time, → forward. */
export function ConnectionViewer({ items, index, onIndex, onClose, title }: { items: ViewItem[]; index: number; onIndex: (i: number) => void; onClose: () => void; title?: string }) {
  const it = items[index];
  const [d, setD] = useState<any>(null);
  const [err, setErr] = useState('');
  const [revealId, setRevealId] = useState(''); // reveal applies to one item only, never carried to the next
  const reveal = !!it && revealId === it.id;
  const closeRef = useRef<HTMLButtonElement>(null);
  const [host, setHost] = useState<Element | null>(null);
  useEffect(() => { setHost(document.fullscreenElement || document.body); closeRef.current?.focus(); }, []);
  useEffect(() => {
    if (!it) return;
    let live = true; if (!reveal) setD(null); setErr('');
    api('/api/agents/item?id=' + encodeURIComponent(it.id) + (reveal ? '&reveal=1' : ''))
      .then(x => { if (live) setD(reveal ? { ...x, revealed: true } : x); }).catch(e => { if (live) setErr(e.message); });
    return () => { live = false; };
  }, [it?.id, reveal]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    // capture phase so Escape closes only the viewer, not a modal underneath it
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
      else if (e.key === 'ArrowLeft' && index < items.length - 1) { e.stopPropagation(); onIndex(index + 1); }
      else if (e.key === 'ArrowRight' && index > 0) { e.stopPropagation(); onIndex(index - 1); }
    };
    document.addEventListener('keydown', k, true);
    return () => document.removeEventListener('keydown', k, true);
  }, [index, items.length, onClose, onIndex]);
  if (!it || !host) return null;
  const Icon = ICON[d?.viewer] || Plug;
  return createPortal(
    <div className="cv-scrim" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <aside className="cv-drawer" role="dialog" aria-modal="true" aria-label={title || 'Connection viewer'}>
        <header className="cv-head">
          <Icon size={16} />
          <div className="cv-head-t">
            <strong title={d?.label || it.label}>{d?.verb || it.verb || 'Action'}{title ? <span className="muted"> · {title}</span> : null}</strong>
            <span className="muted small">
              {it.agent ? `${it.agent} · ` : ''}{fmtTime(d?.at || it.at)} ({ago(d?.at || it.at)}){d?.durationMs != null ? ` · took ${dur(d.durationMs)}` : ''}
            </span>
          </div>
          {d?.viewer === 'terminal' && d.exitCode != null && <Pill tone={d.exitCode === 0 ? 'ok' : 'bad'}>exit {d.exitCode}</Pill>}
          {d?.viewer === 'aws' && <Pill tone={(d.sensitive || isRiskTarget({ label: d.profile })) ? 'warn' : 'info'}>{d.profile}</Pill>}
          {d?.status && !['completed'].includes(d.status) && <Pill tone={d.status === 'failed' ? 'bad' : 'info'}>{d.status}</Pill>}
          <div className="cv-nav">
            <button className="btn ghost small icon" disabled={index >= items.length - 1} onClick={() => onIndex(index + 1)} aria-label="Older action" title="Older (←)"><ChevronLeft size={15} /></button>
            <span className="muted small">{items.length - index} / {items.length}</span>
            <button className="btn ghost small icon" disabled={index <= 0} onClick={() => onIndex(index - 1)} aria-label="Newer action" title="Newer (→)"><ChevronRight size={15} /></button>
            <button ref={closeRef} className="btn ghost small icon" onClick={onClose} aria-label="Close viewer"><X size={15} /></button>
          </div>
        </header>
        <div className="cv-body">
          {err ? <p className="error">{err}</p> : !d ? <Empty>Loading…</Empty> : <>
            {d.label && !['browser', 'terminal'].includes(d.viewer) && <p className="cv-label">{d.label}</p>}
            <Body d={d} onReveal={() => it && setRevealId(it.id)} />
          </>}
        </div>
      </aside>
    </div>,
    host,
  );
}
