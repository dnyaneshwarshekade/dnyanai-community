'use client';
// The Daily Wall, showing Asana tasks: cork board or pattern cards with draggable notes,
// a column board, the side lists and the due-date calendar.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Maximize2, Minimize2, ScanLine } from 'lucide-react';
import { cx } from '@/lib/format';
import { asDate, priorityOf, shortDay, signals, type Task } from '@/lib/asana';
import { patterns } from './wallPatterns';

export type Rank = { n: number; why: string; next: string };
export type Kind = 'done' | 'reopen' | 'snooze' | 'comment';
export type Handlers = { onAct: (kind: Kind, t: Task) => void; onDetails: (gid: string) => void };

const COLOURS: Record<string, { bg: string; ink: string; pin: string }> = {
  today: { bg: '#fff3a1', ink: '#3f2e00', pin: '#c2410c' },
  overdue: { bg: '#ffc7de', ink: '#4a1028', pin: '#be185d' },
  upcoming: { bg: '#bfe9ff', ink: '#083344', pin: '#0369a1' },
  done: { bg: '#d4f7b0', ink: '#14532d', pin: '#15803d' },
  nodate: { bg: '#e4ccff', ink: '#3b0764', pin: '#7e22ce' },
};

const hash = (s: string) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return h; };

export function dueLabel(t: Task, today: string) {
  if (t.completed) return 'Done';
  if (!t.due) return 'No date';
  const n = Math.round((asDate(t.due).getTime() - asDate(today).getTime()) / 864e5);
  if (n === 0) return 'Today';
  if (n === 1) return 'Tomorrow';
  if (n === -1) return 'Yesterday';
  if (n < 0) return `${-n}d overdue`;
  return n <= 14 ? `In ${n}d` : shortDay(t.due);
}

/** The due day. Says so when it is the Custom date field and no Asana due date is set. */
export function Due({ t, today }: { t: Task; today: string }) {
  const why = !t.completed && t.due ? `${t.dueFrom === 'custom' ? 'Custom date' : 'Due date'} ${shortDay(t.due)}` : undefined;
  return <span className={cx('dw-due', t.bucket === 'overdue' && 'late')} title={why}>{dueLabel(t, today)}</span>;
}

export function Priority({ t }: { t: Task }) {
  const p = priorityOf(t);
  if (!p) return null;
  const tone = /urgent|critical|highest|high|p0/i.test(p) ? 'p0' : /med|normal|p1/i.test(p) ? 'p1' : 'p2';
  return <span className={cx('dw-pri', tone)} title="Priority in Asana"><i />{p}</span>;
}

// ---------- the pinned notes ----------
type Pos = Record<string, [number, number]>;
const POS_KEY = 'kw-wall-pos';
const readPos = (): Pos => { try { return JSON.parse(localStorage.getItem(POS_KEY) || '{}'); } catch { return {}; } };
const savePos = (p: Pos) => { try { localStorage.setItem(POS_KEY, JSON.stringify(p)); } catch {} };

export function Wall({ tasks, cards, view, today, ranks, openGid, notes, arrange, empty, onToggle, onAct, onDetails }: {
  tasks: Task[]; cards: boolean; view: string; today: string; ranks: Map<string, Rank>; openGid: string; notes: string | null;
  arrange: number; empty: ReactNode; onToggle: (gid: string) => void;
} & Handlers) {
  const surface = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [pos, setPos] = useState<Pos>(readPos);
  const [live, setLive] = useState<{ gid: string; x: number; y: number } | null>(null);
  const [front, setFront] = useState('');
  const [scrolled, setScrolled] = useState(false);
  const drag = useRef<{ gid: string; sx: number; sy: number; ox: number; oy: number; x: number; y: number; moved: boolean } | null>(null);
  const pan = useRef<{ sx: number; sy: number; left: number; top: number } | null>(null);
  const arranged = useRef(arrange);

  useLayoutEffect(() => {
    const el = surface.current!;
    const read = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => { surface.current?.scrollTo({ left: 0, top: 0 }); }, [view]);
  useEffect(() => {
    if (arranged.current === arrange) return;
    arranged.current = arrange;
    setPos(p => {
      const next = Object.fromEntries(Object.entries(p).filter(([k]) => !k.startsWith(view + ':'))) as Pos;
      savePos(next);
      return next;
    });
    surface.current?.scrollTo({ left: 0, top: 0, behavior: 'smooth' });
  }, [arrange, view]);

  const noteW = cards ? 245 : 220, stepX = noteW + (cards ? 24 : 18), stepY = cards ? 326 : 288;
  const cols = Math.max(1, Math.floor((size.w - 20) / stepX));
  const at = (gid: string, i: number): [number, number] =>
    live?.gid === gid ? [live.x, live.y] : pos[`${view}:${gid}`] || [20 + (i % cols) * stepX, 22 + Math.floor(i / cols) * stepY];
  const placed = tasks.map((t, i) => ({ t, xy: at(t.gid, i) }));
  const width = Math.max(size.w, ...placed.map(p => p.xy[0] + noteW + 60));
  const height = Math.max(size.h, ...placed.map(p => p.xy[1] + stepY + 80));

  const move = (gid: string, x: number, y: number) => setPos(p => {
    const next = { ...p, [`${view}:${gid}`]: [Math.max(8, x), Math.max(8, y)] as [number, number] };
    savePos(next);
    return next;
  });

  const down = (e: PointerEvent, gid: string, xy: [number, number]) => {
    if ((e.target as HTMLElement).closest('button,a,input,textarea,select,.dw-full')) return;
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setFront(gid);
    drag.current = { gid, sx: e.clientX, sy: e.clientY, ox: xy[0], oy: xy[1], x: xy[0], y: xy[1], moved: false };
  };
  const onMove = (e: PointerEvent) => {
    const d = drag.current;
    if (d) {
      const dx = e.clientX - d.sx, dy = e.clientY - d.sy;
      if (!d.moved && Math.abs(dx) + Math.abs(dy) < 5) return;
      d.moved = true;
      d.x = Math.max(8, d.ox + dx); d.y = Math.max(8, d.oy + dy);
      setLive({ gid: d.gid, x: d.x, y: d.y });
    } else if (pan.current) {
      surface.current!.scrollLeft = pan.current.left - (e.clientX - pan.current.sx);
      surface.current!.scrollTop = pan.current.top - (e.clientY - pan.current.sy);
    }
  };
  const onUp = () => {
    const d = drag.current;
    drag.current = null; pan.current = null;
    if (!d) return;
    if (d.moved) move(d.gid, d.x, d.y); else onToggle(d.gid);
    setLive(null);
  };

  return <div className="dw-stage">
    <div ref={surface} className={cx('dw-surface', cards ? 'cards' : 'cork')} tabIndex={-1}
      onPointerDown={e => {
        // empty board: drag to pan with a mouse; touch already scrolls
        if (e.pointerType !== 'mouse' || e.button !== 0 || e.target !== e.currentTarget.firstElementChild) return;
        pan.current = { sx: e.clientX, sy: e.clientY, left: surface.current!.scrollLeft, top: surface.current!.scrollTop };
      }}
      onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={() => { drag.current = null; pan.current = null; setLive(null); }}
      onScroll={e => setScrolled(e.currentTarget.scrollLeft > 40 || e.currentTarget.scrollTop > 40)}>
      <div className="dw-canvas" style={{ width, height }}>
        {!tasks.length && <div className="dw-empty">{empty}</div>}
        {size.w > 0 && placed.map(({ t, xy }, i) => {
          const colour = COLOURS[t.completed ? 'done' : t.bucket] || COLOURS.nodate;
          const pattern = patterns[hash(t.gid) % patterns.length];
          const open = openGid === t.gid;
          const rank = ranks.get(t.gid);
          const face = <>
            <h5>{t.name}</h5>
            {open
              ? <div className="dw-full" tabIndex={0}>{notes ?? t.snippet ?? ''}{notes === null && <span className="dw-loading"> Loading…</span>}</div>
              : t.snippet && <p className="dw-text">{t.snippet}</p>}
            {rank && <p className="dw-why">{rank.why}{open && rank.next && <><br /><b>Next:</b> {rank.next}</>}</p>}
          </>;
          return <article key={t.gid} data-gid={t.gid} tabIndex={0} aria-label={`${t.name}. ${dueLabel(t, today)}. Enter to open, arrow keys to move.`}
            className={cx('dw-note', cards && 'card', open && 'open', t.completed && 'done', live?.gid === t.gid && 'dragging')}
            style={{
              left: xy[0], top: xy[1], zIndex: open ? 600 : front === t.gid ? 500 : 10 + i,
              transform: `rotate(${open ? 0 : (hash(t.gid) % 7) - 3}deg)`,
              '--bg': colour.bg, '--ink': colour.ink, '--pin': colour.pin,
            } as CSSProperties}
            onPointerDown={e => down(e, t.gid, xy)}
            onKeyDown={e => {
              if (e.target !== e.currentTarget) return;
              if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle(t.gid); return; }
              const step = e.shiftKey ? 40 : 10;
              const delta = ({ ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] } as Record<string, number[]>)[e.key];
              if (delta) { e.preventDefault(); move(t.gid, xy[0] + delta[0], xy[1] + delta[1]); }
            }}>
            {!cards && <span className="dw-pin" aria-hidden />}
            {rank && <span className="dw-rank" title="The model says take this one in this order">{rank.n}</span>}
            <button className="dw-expand" aria-label={open ? 'Collapse note' : 'Expand note'} title={open ? 'Collapse' : 'Expand'} onClick={() => onToggle(t.gid)}>
              {open ? <Minimize2 size={11} /> : <Maximize2 size={11} />}
            </button>
            {cards
              ? <div className={cx('dw-art bg-gradient-to-b', pattern.gradient)}><div className="dw-doodle" aria-hidden>{pattern.svg}</div><div className="dw-face">{face}</div></div>
              : <div className="dw-face">{face}</div>}
            {t.completed && <span className="dw-cross" aria-hidden><i /><i /></span>}
            <div className="dw-foot">
              <p><Due t={t} today={today} /><Priority t={t} />{t.project && <span className="dw-proj" title={t.project}>{t.project}</span>}</p>
              {signals(t, today).length > 0 && <p className="dw-sig" title={signals(t, today).join(' · ')}>{signals(t, today).join(' · ')}</p>}
              <div className="dw-chips">
                {t.completed
                  ? <button onClick={() => onAct('reopen', t)}>Reopen</button>
                  : <><button className="solid" onClick={() => onAct('done', t)}>Done</button><button onClick={() => onAct('snooze', t)}>Snooze</button></>}
                <button onClick={() => onDetails(t.gid)}>Details</button>
                {open && <button onClick={() => onAct('comment', t)}>Comment</button>}
                {open && t.url && <a href={t.url} target="_blank" rel="noopener noreferrer">Asana ↗</a>}
              </div>
            </div>
          </article>;
        })}
      </div>
    </div>
    {scrolled && <button className="dw-recenter" title="Back to the first note" aria-label="Back to the first note" onClick={() => surface.current?.scrollTo({ left: 0, top: 0, behavior: 'smooth' })}><ScanLine size={18} /></button>}
  </div>;
}

// ---------- column board ----------
export function Columns({ columns, today, onAct, onDetails }: { columns: { title: string; tone?: string; tasks: Task[] }[]; today: string } & Handlers) {
  return <div className="dw-columns">{columns.map(c => <section key={c.title} className="dw-col">
    <h4 className={c.tone}>{c.title} <small>({c.tasks.length})</small></h4>
    <div className="dw-col-body" tabIndex={0}>
      {c.tasks.map(t => <article key={t.gid} data-gid={t.gid}>
        <button className="dw-name" onClick={() => onDetails(t.gid)}>{t.name}</button>
        <p><Due t={t} today={today} /><Priority t={t} />{t.url && <a href={t.url} target="_blank" rel="noopener noreferrer">Asana</a>}{signals(t, today).length > 0 && <span className="dw-sig">{signals(t, today).join(' · ')}</span>}</p>
        <div className="dw-chips">
          {t.completed
            ? <button onClick={() => onAct('reopen', t)}>Reopen</button>
            : <><button className="brand" onClick={() => onAct('done', t)}>Done</button><button onClick={() => onAct('snooze', t)}>Snooze</button><button onClick={() => onAct('comment', t)}>Comment</button></>}
        </div>
      </article>)}
      {!c.tasks.length && <p className="dw-none">Nothing here.</p>}
    </div>
  </section>)}</div>;
}

// ---------- side lists ----------
export function MiniList({ title, tasks, today, selected, onAct, onDetails }: { title: string; tasks: Task[]; today: string; selected: string } & Handlers) {
  return <section className="dw-list">
    <h4>{title} <small>({tasks.length})</small></h4>
    {tasks.length ? <ul tabIndex={0}>{tasks.map(t => <li key={t.gid} className={cx(selected === t.gid && 'on')}>
      <div>
        <button className="dw-name" onClick={() => onDetails(t.gid)} title={t.name}>{t.name}</button>
        {!t.completed && <button className="dw-link" onClick={() => onAct('done', t)}>Done</button>}
      </div>
      <p><Due t={t} today={today} /><Priority t={t} />{t.project && <span className="dw-proj">{t.project}</span>}</p>
    </li>)}</ul> : <p className="dw-none">Nothing here.</p>}
  </section>;
}

// ---------- calendar ----------
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export function Calendar({ selected, today, counts, onPick }: { selected: string; today: string; counts: Map<string, number>; onPick: (d: string) => void }) {
  const [month, setMonth] = useState(() => selected.slice(0, 7));
  const first = asDate(month + '-01');
  const start = new Date(first.getFullYear(), first.getMonth(), 1 - first.getDay());
  const days = Array.from({ length: 42 }, (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));
  const step = (n: number) => setMonth(iso(new Date(first.getFullYear(), first.getMonth() + n, 1)).slice(0, 7));
  return <div className="dw-cal" role="dialog" aria-label="Due dates">
    <header>
      <button aria-label="Previous month" onClick={() => step(-1)}><ChevronLeft size={14} /></button>
      <b>{first.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })}</b>
      <button aria-label="Next month" onClick={() => step(1)}><ChevronRight size={14} /></button>
    </header>
    <div className="dw-cal-grid">
      {['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((d, i) => <span key={i}>{d}</span>)}
      {days.map(d => {
        const key = iso(d), n = counts.get(key) || 0;
        return <button key={key} className={cx(d.getMonth() !== first.getMonth() && 'out', key === today && 'today', key === selected && 'on')}
          aria-label={`${shortDay(key)}${n ? `, ${n} due` : ''}`} onClick={() => onPick(key)}>
          {d.getDate()}{n > 1 ? <em>{n > 9 ? '9+' : n}</em> : n === 1 ? <i /> : null}
        </button>;
      })}
    </div>
  </div>;
}
