'use client';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Files, Workflow, Network, BrainCircuit, Activity, Atom, RadioTower, Shuffle, ShieldCheck, Server, SlidersHorizontal, Menu, PanelLeftClose, PanelLeftOpen, RefreshCw, Sun, Moon, LogOut, Search, Smile, type LucideIcon } from 'lucide-react';
import { api } from '@/lib/api';
import { cx } from '@/lib/format';
import { Admin, SUBS, TABS, type Tab } from './admin';
import { Pill, useUi } from './ui';
import DnyanPresence from './DnyanPresence';
import VersionBadge from './VersionBadge';
import CommandPalette from './CommandPalette';

const GROUPS: { label: string; items: [Tab, LucideIcon][] }[] = [
  { label: 'Monitor', items: [['live', Activity], ['agents', Atom], ['brain', BrainCircuit], ['tasks', RadioTower], ['providers', Shuffle]] },
  { label: 'Manage', items: [['studio', Network], ['engines', Workflow], ['media', Files], ['access', ShieldCheck]] },
  { label: 'System', items: [['services', Server], ['config', SlidersHorizontal], ['avatar', Smile]] },
];

const isDarkNow = () => {
  const t = document.documentElement.dataset.theme;
  return t ? t === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
};

export default function Shell({ user, tab, onLogout, children }: { user: string; tab: Tab; onLogout: () => void; children: ReactNode }) {
  const { confirm } = useUi();
  const [state, setState] = useState<any>(null);
  const [updated, setUpdated] = useState('');
  const [auto, setAuto] = useState(true);
  const [navOpen, setNavOpen] = useState(false);
  const [dark, setDark] = useState(false);
  const [cmdkOpen, setCmdkOpen] = useState(false);
  // desktop sidebar: 'auto' = icon rail that opens on hover, 'pinned' = always open
  const [pinned, setPinned] = useState(false);
  const [peek, setPeek] = useState(false);
  const peekTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => { try { setPinned(localStorage.getItem('dnyanadmin-sidebar') === 'pinned'); } catch {} }, []);
  const togglePin = useCallback(() => setPinned(p => {
    const n = !p;
    try { localStorage.setItem('dnyanadmin-sidebar', n ? 'pinned' : 'auto'); } catch {}
    if (!n) setPeek(false);
    return n;
  }), []);
  const schedulePeek = useCallback((open: boolean, ms: number) => {
    if (peekTimer.current) clearTimeout(peekTimer.current);
    peekTimer.current = setTimeout(() => setPeek(open), ms);
  }, []);
  useEffect(() => () => { if (peekTimer.current) clearTimeout(peekTimer.current); }, []);
  const dirty = useRef(false);
  const setDirty = useCallback((d: boolean) => { dirty.current = d; }, []);
  const isDirty = useCallback(() => dirty.current, []);

  useEffect(() => { setDark(isDarkNow()); }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') { e.preventDefault(); togglePin(); return; }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdkOpen(o => !o);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [togglePin]);
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (dirty.current) { e.preventDefault(); e.returnValue = ''; } };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);

  const loadState = useCallback(async () => {
    const s = await api('/api/state');
    setState(s); setUpdated(new Date().toLocaleTimeString());
    return s;
  }, []);
  useEffect(() => { loadState().catch(() => {}); }, [loadState]);

  const go = useCallback(async (t: Tab) => {
    if (t !== tab && dirty.current && !(await confirm('Unsaved changes', 'Leave this page and discard your changes?', 'Discard', true))) return;
    dirty.current = false;
    location.hash = t;
  }, [tab, confirm]);
  useEffect(() => { dirty.current = false; setNavOpen(false); }, [tab]);

  const toggleTheme = () => {
    const next = isDarkNow() ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('dnyanadmin-theme', next); } catch {}
    setDark(next === 'dark');
  };

  // health pill
  const b = state?.bridge || {};
  const bridgeSvc = (state?.services || []).find((x: any) => ['dnyanai-bridge', 'wa-t3-bridge'].includes(x.unit));
  const busy = (b.pending?.length || 0);
  const health = !state ? { tone: '', text: '…' }
    : b.error || bridgeSvc?.active !== 'active' ? { tone: 'bad', text: 'Bridge down' }
    : b.wacliDownSince ? { tone: 'warn', text: 'wacli down' }
    : state.findings?.crit ? { tone: 'bad', text: `${state.findings.crit} critical finding${state.findings.crit > 1 ? 's' : ''}` }
    : state.findings?.warn ? { tone: 'warn', text: `${state.findings.warn} warning${state.findings.warn > 1 ? 's' : ''}` }
    : busy ? { tone: 'info', text: `${busy} working` } : { tone: 'ok', text: 'Idle · healthy' };

  const gh = user?.startsWith('github:') ? user.slice(7) : '';

  return (
    <Admin.Provider value={{ state, loadState, auto, go, setDirty, isDirty }}>
      <div className={cx('app', navOpen && 'nav-open', !pinned && 'rail', !pinned && peek && 'peek', 'fit-page')} onClick={e => { if (e.target === e.currentTarget) setNavOpen(false); }}>
        <aside className="sidebar"
          onMouseEnter={() => !pinned && schedulePeek(true, 90)}
          onMouseLeave={() => !pinned && schedulePeek(false, 320)}
          onFocus={() => !pinned && schedulePeek(true, 0)}
          onBlur={e => { if (!pinned && !e.currentTarget.contains(e.relatedTarget as Node)) schedulePeek(false, 200); }}>
          <div className="brand"><DnyanPresence state={state} busy={busy} go={go} /><span className="brand-text">DnyanAdmin</span>
            <button className="btn ghost icon small pin-btn" onClick={togglePin} aria-pressed={pinned}
              title={pinned ? 'Auto-hide sidebar (Ctrl+B)' : 'Keep sidebar open (Ctrl+B)'} aria-label={pinned ? 'Auto-hide sidebar' : 'Keep sidebar open'}>
              {pinned ? <PanelLeftClose size={15} /> : <PanelLeftOpen size={15} />}
            </button>
          </div>
          <div className="side-tools top">
            <button type="button" className="side-item" onClick={() => setCmdkOpen(true)} title="Quick jump (Ctrl+K / ⌘K)" aria-label="Open command palette">
              <Search size={18} /><span className="nav-text">Quick jump…</span><kbd className="nav-text">⌘K</kbd>
            </button>
            <div className={cx('side-item side-health', health.tone && 'tone-' + health.tone)} title={health.text} role="status">
              <span className="hdot" aria-hidden /><span className="nav-text">{health.text}</span>
            </div>
          </div>
          <nav>
            {GROUPS.map(g => (
              <div key={g.label} className="nav-group">
                <p className="nav-label">{g.label}</p>
                {g.items.map(([t, Icon]) => (
                  <a key={t} href={'#' + t} className={tab === t ? 'active' : ''} aria-current={tab === t ? 'page' : undefined}
                    title={!pinned && !peek ? TABS[t] : undefined}
                    onClick={e => { e.preventDefault(); go(t); if (!pinned) schedulePeek(false, 150); }}>
                    <Icon size={18} strokeWidth={2} /><span className="nav-text">{TABS[t]}</span>
                  </a>
                ))}
              </div>
            ))}
          </nav>
          <div className="side-tools">
            <VersionBadge />
            <button type="button" className="side-item" onClick={() => setAuto(a => !a)} aria-pressed={auto}
              title={`Auto refresh ${auto ? 'on' : 'off'}${updated ? ' · updated ' + updated : ''}`}>
              <RefreshCw size={18} className={cx(auto && 'spin-slow')} />
              <span className="nav-text side-two"><span>Auto refresh</span>{updated && <small>updated {updated}</small>}</span>
              <span className={cx('nav-text mini-switch', auto && 'on')} aria-hidden />
            </button>
            <button type="button" className="side-item" onClick={toggleTheme} title="Toggle theme" aria-label="Toggle theme">
              {dark ? <Sun size={18} /> : <Moon size={18} />}<span className="nav-text">{dark ? 'Light mode' : 'Dark mode'}</span>
            </button>
          </div>
          <div className="sidebar-foot">
            <span className="avatar">{gh ? gh.slice(0, 2).toUpperCase() : 'T'}</span>
            <span className="who"><span className="name">{gh ? '@' + gh : 'token session'}</span><span className="sub">Administrator</span></span>
            <button className="btn ghost icon small" title="Sign out" aria-label="Sign out"
              onClick={async () => { await api('/api/logout', { method: 'POST' }).catch(() => {}); onLogout(); }}>
              <LogOut size={16} />
            </button>
          </div>
        </aside>
        <main>
          <header className="topbar">
            <button className="btn ghost icon small menu-btn" aria-label="Menu" onClick={() => setNavOpen(o => !o)}><Menu size={18} /></button>
            <div className="crumbs"><span>DnyanAdmin</span><span className="sep">/</span><span className="here">{TABS[tab]}</span></div>
            <div className="topbar-right">
              <button type="button" className="cmdk-trigger" onClick={() => setCmdkOpen(true)} title="Quick jump (Ctrl+K / ⌘K)" aria-label="Open command palette">
                <Search size={14} />
              </button>
              <Pill tone={health.tone}>{health.text}</Pill>
            </div>
          </header>
          <div className="page-head"><h1>{TABS[tab]}</h1><p>{SUBS[tab]}</p></div>
          <section className="view">{children}</section>
        </main>
      </div>
      <CommandPalette
        open={cmdkOpen}
        onClose={() => setCmdkOpen(false)}
        go={go}
        state={state}
        dark={dark}
        onToggleTheme={toggleTheme}
        auto={auto}
        onToggleAuto={() => setAuto(a => !a)}
        onRefresh={() => { loadState().catch(() => {}); }}
      />
    </Admin.Provider>
  );
}
