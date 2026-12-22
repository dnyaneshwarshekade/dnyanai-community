'use client';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { cx, elapsed } from '@/lib/format';

/* ---------- toasts + modal (one provider) ---------- */
type Toast = { id: number; msg: string; kind: string };
type ModalSpec = { title: string; body: ReactNode; buttons?: ReactNode } | null;
type UiCtx = {
  toast: (msg: string, kind?: '' | 'ok' | 'bad') => void;
  modal: (title: string, body: ReactNode, buttons?: ReactNode) => void;
  closeModal: () => void;
  confirm: (title: string, text: ReactNode, okLabel?: string, danger?: boolean) => Promise<boolean>;
  act: <T>(fn: () => Promise<T>, okMsg?: string) => Promise<T | undefined>;
};
const Ui = createContext<UiCtx>(null as any);
export const useUi = () => useContext(Ui);

export function UiProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [spec, setSpec] = useState<ModalSpec>(null);
  const seq = useRef(0);
  const toast = useCallback((msg: string, kind: '' | 'ok' | 'bad' = '') => {
    const id = ++seq.current;
    setToasts(t => [...t, { id, msg, kind }]);
    setTimeout(() => setToasts(t => t.filter(x => x.id !== id)), kind === 'bad' ? 7000 : 3500);
  }, []);
  const closeModal = useCallback(() => setSpec(null), []);
  const modal = useCallback((title: string, body: ReactNode, buttons?: ReactNode) => setSpec({ title, body, buttons }), []);
  const confirm = useCallback((title: string, text: ReactNode, okLabel = 'Confirm', danger = false) =>
    new Promise<boolean>(res => {
      const done = (v: boolean) => { setSpec(null); res(v); };
      setSpec({
        title, body: <p className="m-0">{text}</p>,
        buttons: <>
          <button className="btn" onClick={() => done(false)}>Cancel</button>
          <button className={cx('btn', danger ? 'danger' : 'primary')} onClick={() => done(true)} autoFocus>{okLabel}</button>
        </>,
      });
    }), []);
  const act = useCallback(async <T,>(fn: () => Promise<T>, okMsg?: string) => {
    try { const r = await fn(); if (okMsg) toast(okMsg, 'ok'); return r; }
    catch (e: any) { toast(e.message, 'bad'); return undefined; }
  }, [toast]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setSpec(null); };
    document.addEventListener('keydown', k);
    return () => document.removeEventListener('keydown', k);
  }, []);
  return (
    <Ui.Provider value={{ toast, modal, closeModal, confirm, act }}>
      {children}
      {spec && (
        <div className="modal" role="dialog" aria-modal="true" onClick={e => { if (e.target === e.currentTarget) setSpec(null); }}>
          <div className="modal-card">
            <div className="modal-head">
              <h3>{spec.title}</h3>
              <button className="btn ghost icon small" aria-label="Close" onClick={() => setSpec(null)}><X size={16} /></button>
            </div>
            <div className="modal-body">{spec.body}</div>
            {spec.buttons && <div className="modal-foot">{spec.buttons}</div>}
          </div>
        </div>
      )}
      <div className="toasts">{toasts.map(t => <div key={t.id} className={cx('toast', t.kind)}>{t.msg}</div>)}</div>
    </Ui.Provider>
  );
}

/* ---------- building blocks (portal patterns) ---------- */
export function Panel({ title, right, children, className }: { title?: ReactNode; right?: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <div className={cx('panel', className)}>
      {(title || right) && <div className="panel-head">{typeof title === 'string' ? <h2>{title}</h2> : title}{right}</div>}
      {children}
    </div>
  );
}
export const Body = ({ flush, className, style, children }: { flush?: boolean; className?: string; style?: React.CSSProperties; children?: ReactNode }) =>
  <div className={cx('panel-body', flush && 'flush', className)} style={style}>{children}</div>;

export function trackSpotlight({ currentTarget, clientX, clientY }: React.MouseEvent<HTMLElement>) {
  const rect = currentTarget.getBoundingClientRect();
  currentTarget.style.setProperty('--mx', (clientX - rect.left) + 'px');
  currentTarget.style.setProperty('--my', (clientY - rect.top) + 'px');
}

export const Stat = ({ label, value, sub, tone, spark, delta, deltaTone }: {
  label: string; value: ReactNode; sub?: ReactNode; tone?: string; spark?: number[]; delta?: string; deltaTone?: 'ok' | 'bad' | 'warn' | 'info';
}) => (
  <div className={cx('stat spotlight-card', tone)}
    onMouseMove={trackSpotlight}>
    <div className="label">{label}</div>
    <div className="stat-main">
      <div className="value">{typeof value === 'number' ? <AnimatedNumber value={value} /> : value}</div>
      {delta && <span className={cx('stat-delta', deltaTone)}>{delta}</span>}
      {spark && spark.length > 1 && <Sparkline data={spark} tone={tone} />}
    </div>
    {sub && <div className="sub">{sub}</div>}
  </div>
);

/** Smoothly rolls numeric KPI changes (respects prefers-reduced-motion). */
export function AnimatedNumber({ value, suffix = '' }: { value: number; suffix?: string }) {
  const [shown, setShown] = useState(value);
  const prev = useRef(value);
  useEffect(() => {
    const start = prev.current;
    prev.current = value;
    if (start === value || (typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches)) {
      setShown(value);
      return;
    }
    const t0 = performance.now();
    const dur = 380;
    let raf = 0;
    const tick = (now: number) => {
      const k = Math.min(1, (now - t0) / dur);
      const ease = 1 - Math.pow(1 - k, 3);
      setShown(Math.round(start + (value - start) * ease));
      if (k < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value]);
  return <>{shown}{suffix}</>;
}

/** Minimal SVG sparkline + area chart (21st.dev bklit-sparkline style). */
export function Sparkline({ data, tone, height = 26, width = 74 }: { data: number[]; tone?: string; height?: number; width?: number }) {
  const [hover, setHover] = useState<number | null>(null);
  if (data.length < 2) return null;
  const min = Math.min(...data), max = Math.max(...data);
  const span = max - min || 1;
  const pts = data.map((v, i) => [2 + (i / (data.length - 1)) * (width - 4), height - 3 - ((v - min) / span) * (height - 6)] as const);
  const line = pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const area = `${line} L${pts[pts.length - 1][0].toFixed(1)},${height} L${pts[0][0].toFixed(1)},${height} Z`;
  const hi = hover != null ? pts[hover] : null;
  return (
    <svg className={cx('spark', tone)} width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden
      onMouseMove={e => {
        const r = e.currentTarget.getBoundingClientRect();
        const idx = Math.min(data.length - 1, Math.max(0, Math.round(((e.clientX - r.left) / r.width) * (data.length - 1))));
        setHover(idx);
      }}
      onMouseLeave={() => setHover(null)}>
      <path className="spark-area" d={area} />
      <path className="spark-line" d={line} />
      {hi && <circle className="spark-dot" cx={hi[0]} cy={hi[1]} r={2.6} />}
    </svg>
  );
}

/** Segmented progress meter (21st.dev dashboardcn-segmented-meter style). */
export function SegmentedMeter({ value, max = 100, segments = 16, tone = 'ok', label }: {
  value: number; max?: number; segments?: number; tone?: string; label?: string;
}) {
  const ratio = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;
  const filled = Math.round(ratio * segments);
  return (
    <div className={cx('seg-meter', tone)} role="meter" aria-valuenow={value} aria-valuemin={0} aria-valuemax={max} aria-label={label}>
      {Array.from({ length: segments }, (_, i) => (
        <span key={i} className={cx('seg-bar', i < filled && 'on')} />
      ))}
    </div>
  );
}

export const Pill = ({ tone, dot = true, title, children, className }: { tone?: string; dot?: boolean; title?: string; children: ReactNode; className?: string }) =>
  <span className={cx('pill', tone, !dot && 'nodot', className)} title={title}>{children}</span>;

export const Empty = ({ icon, children }: { icon?: ReactNode; children: ReactNode }) =>
  <div className="empty">{icon && <div className="big">{icon}</div>}{children}</div>;

/** A button that disables itself while its async onClick runs. */
export function Btn({ onClick, className, children, ...rest }: { onClick?: (e: React.MouseEvent) => any; className?: string; children: ReactNode; [k: string]: any }) {
  const [busy, setBusy] = useState(false);
  return (
    <button {...rest} className={cx('btn', className)} disabled={busy || rest.disabled}
      onClick={async e => { if (!onClick) return; setBusy(true); try { await onClick(e); } finally { setBusy(false); } }}>
      {children}
    </button>
  );
}

export const Switch = ({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label?: ReactNode }) => (
  <label className="switch-label">
    <input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} />
    <span className="switch" />{label}
  </label>
);

/** Live "m:ss" counter. */
export function Since({ t }: { t: string | number }) {
  const [, setN] = useState(0);
  useEffect(() => { const i = setInterval(() => setN(n => n + 1), 1000); return () => clearInterval(i); }, []);
  return <span className="timer">{elapsed(t)}</span>;
}

/** Log viewer: colours errors/successes, sticks to the newest line unless the reader scrolled up. */
export function LogView({ lines, limit = 2000, tall }: { lines: (string | { at: string; text: string })[]; limit?: number; tall?: boolean }) {
  const ref = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  useLayoutEffect(() => { const el = ref.current; if (el && stick.current) el.scrollTop = el.scrollHeight; }, [lines]);
  return (
    <pre ref={ref} className={cx('log', tall && 'tall')}
      onScroll={e => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}>
      {lines.slice(-limit).map((l, i) => {
        const t = typeof l === 'string' ? l : `${l.at} ${l.text}`;
        const cls = /error|failed|REJECTED|❌|couldn't/i.test(t) ? 'hl-err' : /accepted|✅|completed|done/i.test(t) ? 'hl-ok' : /warn|retry|timeout|late-decrypted/i.test(t) ? 'hl-warn' : '';
        const m = /^(\S+)\s([\s\S]*)$/.exec(t);
        return (
          <div key={i} className={cls}>
            {m ? <><span className="ts">{logTime(m[1])} </span>{m[2]}</> : t}
          </div>
        );
      })}
    </pre>
  );
}

/** The time part of a log stamp, in India time: bridge lines are UTC ("…Z"), journal lines already carry +05:30. */
function logTime(stamp: string) {
  const utc = /Z$/.test(stamp) ? new Date(stamp) : null;
  if (utc && !Number.isNaN(utc.getTime())) return utc.toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour12: false });
  return stamp.replace(/^\d{4}-\d\d-\d\dT/, '').replace(/\.\d+Z$|\+\d\d:?\d\d$/, '');
}

/** Interval runner that pauses when auto refresh is off or the tab is hidden. */
export function usePoll(fn: () => Promise<any>, ms: number, enabled: boolean) {
  const f = useRef(fn);
  f.current = fn;
  useEffect(() => {
    if (!enabled) return;
    const i = setInterval(() => { if (!document.hidden) f.current().catch(() => {}); }, ms);
    return () => clearInterval(i);
  }, [ms, enabled]);
}
