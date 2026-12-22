'use client';
// Global Cmd/Ctrl+K Command Palette (21st.dev command-palette pattern):
// fuzzy/highlighted search, grouped results (tabs, live runs, services, projects, quick actions),
// full keyboard navigation (ArrowUp/Down, Home/End, Enter, Escape) and body scroll lock.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Files, Building2, BrainCircuit, Shuffle, Smile,
  Activity, Atom, RadioTower, ShieldCheck, FolderGit2, Server, SlidersHorizontal,
  Search, Sun, Moon, RefreshCw, Box, Eye, Zap, CornerDownLeft, Network, Workflow } from 'lucide-react';
import { cx } from '@/lib/format';
import { SUBS, TABS, type Tab } from './admin';

type CmdItem = {
  id: string;
  group: 'Navigate' | 'Live runs' | 'Quick actions' | 'Services' | 'Projects';
  title: string;
  sub?: string;
  icon: ReactNode;
  badge?: string;
  run: () => void;
};

const TAB_ICON: Record<Tab, ReactNode> = {
  live: <Activity size={16} />, agents: <Atom size={16} />, studio: <Network size={16} />, engines: <Workflow size={16} />, media: <Files size={16} />, teams: <Building2 size={16} />, brain: <BrainCircuit size={16} />, tasks: <RadioTower size={16} />, providers: <Shuffle size={16} />,
  access: <ShieldCheck size={16} />,
  services: <Server size={16} />, config: <SlidersHorizontal size={16} />, avatar: <Smile size={16} />,
};

function Highlight({ text, query }: { text: string; query: string }) {
  const q = query.trim().toLowerCase();
  if (!q) return <>{text}</>;
  const idx = text.toLowerCase().indexOf(q);
  if (idx < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, idx)}
      <mark>{text.slice(idx, idx + q.length)}</mark>
      {text.slice(idx + q.length)}
    </>
  );
}

export default function CommandPalette({ open, onClose, go, state, dark, onToggleTheme, auto, onToggleAuto, onRefresh }: {
  open: boolean;
  onClose: () => void;
  go: (t: Tab) => void;
  state: any;
  dark: boolean;
  onToggleTheme: () => void;
  auto: boolean;
  onToggleAuto: () => void;
  onRefresh: () => void;
}) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const items = useMemo<CmdItem[]>(() => {
    const out: CmdItem[] = [];
    const b = state?.bridge || {};
    const liveRuns = [
      ...(b.pending || []).map((x: any) => ({ ...x, kind: 'T3' })),
    ];
    for (const r of liveRuns.slice(0, 8)) {
      out.push({
        id: 'run-' + (r.threadId || r.pendingKey || r.chat || r.since),
        group: 'Live runs',
        title: `${r.kind} · ${r.project || r.chat || 'active run'}`,
        sub: r.task || r.who || 'running now',
        badge: r.waitingForAnswer ? 'asking' : 'live',
        icon: <Zap size={16} />,
        run: () => go(r.kind === 'T3' ? 'agents' : 'live'),
      });
    }

    (Object.keys(TABS) as Tab[]).forEach(t => {
      if (t === 'teams') return;
      out.push({
        id: 'tab-' + t,
        group: 'Navigate',
        title: TABS[t],
        sub: SUBS[t],
        icon: TAB_ICON[t],
        run: () => go(t),
      });
    });

    const openAgentsMap = (m: 'teams' | 'teams3d' | 'teamtable' | '2d' | '3d' | 'flow' | 'flow3d', v?: 'third' | 'first') => {
      try {
        localStorage.setItem('dnyanadmin-map', m);
        if (v) localStorage.setItem('dnyanadmin-map-view', v);
        window.dispatchEvent(new CustomEvent('dnyanadmin-map-change'));
      } catch {}
      go('agents');
    };

    out.push(
      {
        id: 'act-teams',
        group: 'Quick actions',
        title: 'Open Teams 2D Map',
        icon: <Building2 size={16} />,
        run: () => openAgentsMap('teams'),
      },
      {
        id: 'act-teams3d',
        group: 'Quick actions',
        title: 'Open Teams 3D Office',
        icon: <Box size={16} />,
        run: () => openAgentsMap('teams3d'),
      },
      {
        id: 'act-2d',
        group: 'Quick actions',
        title: 'Open Quantum 2D Map',
        sub: 'Switch Agents map to 2D radial constellation',
        icon: <Atom size={16} />,
        run: () => openAgentsMap('2d'),
      },
      {
        id: 'act-3d',
        group: 'Quick actions',
        title: 'Open Quantum 3D Map',
        sub: 'Switch Agents map to interactive 3D constellation',
        icon: <Box size={16} />,
        run: () => openAgentsMap('3d'),
      },
      {
        id: 'act-flow2d',
        group: 'Quick actions',
        title: 'Open Flow 2D Map',
        sub: 'Switch Agents map to 2D orbital flow tree & inspector',
        icon: <Workflow size={16} />,
        run: () => openAgentsMap('flow'),
      },
      {
        id: 'act-flow3d',
        group: 'Quick actions',
        title: 'Open Flow 3D Map',
        sub: 'Switch Agents map to 3D orbital flow tree & inspector',
        icon: <Box size={16} />,
        run: () => openAgentsMap('flow3d'),
      },
      {
        id: 'act-1p',
        group: 'Quick actions',
        title: 'Enter 1st-Person Agent View (Quantum 3D)',
        sub: 'Sit on an agent in 3D space and inspect live task screens',
        icon: <Eye size={16} />,
        run: () => openAgentsMap('3d', 'first'),
      },
      {
        id: 'act-theme',
        group: 'Quick actions',
        title: dark ? 'Switch to Light theme' : 'Switch to Dark theme',
        sub: 'Toggle DnyanAdmin appearance',
        icon: dark ? <Sun size={16} /> : <Moon size={16} />,
        run: onToggleTheme,
      },
      {
        id: 'act-auto',
        group: 'Quick actions',
        title: auto ? 'Pause auto-refresh' : 'Resume auto-refresh',
        sub: 'Toggle live polling across views',
        icon: <RefreshCw size={16} />,
        run: onToggleAuto,
      },
      {
        id: 'act-refresh',
        group: 'Quick actions',
        title: 'Refresh dashboard state now',
        sub: 'Fetch latest /api/state snapshot',
        icon: <RefreshCw size={16} />,
        run: onRefresh,
      },
    );

    for (const s of (state?.services || [])) {
      out.push({
        id: 'svc-' + s.unit,
        group: 'Services',
        title: s.unit,
        sub: s.description || s.active,
        badge: s.active,
        icon: <Server size={16} />,
        run: () => go('services'),
      });
    }

    const projects = state?.config?.projects || {};
    for (const [key, p] of Object.entries<any>(projects)) {
      out.push({
        id: 'proj-' + key,
        group: 'Projects',
        title: key,
        sub: p?.path || '',
        icon: <FolderGit2 size={16} />,
        run: async () => {
          if (!location.hash.startsWith('#studio')) await go('studio');
          if (location.hash.startsWith('#studio')) location.hash = 'studio/instructions/' + encodeURIComponent(key);
        },
      });
    }

    return out;
  }, [state, dark, auto, go, onToggleTheme, onToggleAuto, onRefresh]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    const terms = q.split(/\s+/).filter(Boolean);
    return items.filter(it => {
      const hay = `${it.group} ${it.title} ${it.sub || ''} ${it.badge || ''}`.toLowerCase();
      return terms.every(t => hay.includes(t));
    });
  }, [items, query]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActive(0);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    requestAnimationFrame(() => inputRef.current?.focus());
    return () => { document.body.style.overflow = prevOverflow; };
  }, [open]);

  useEffect(() => {
    setActive(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const row = listRef.current?.querySelector(`[data-idx="${active}"]`) as HTMLElement | null;
    row?.scrollIntoView({ block: 'nearest' });
  }, [active, open]);

  if (!open) return null;

  const exec = (item: CmdItem | undefined) => {
    if (!item) return;
    onClose();
    item.run();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); onClose(); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive(i => filtered.length ? (i + 1) % filtered.length : 0); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); setActive(i => filtered.length ? (i - 1 + filtered.length) % filtered.length : 0); return; }
    if (e.key === 'Home') { e.preventDefault(); setActive(0); return; }
    if (e.key === 'End') { e.preventDefault(); setActive(Math.max(0, filtered.length - 1)); return; }
    if (e.key === 'Enter') { e.preventDefault(); exec(filtered[active]); }
  };

  let lastGroup = '';

  return (
    <div className="cmdk-backdrop" role="dialog" aria-modal="true" aria-label="Command palette"
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={onKeyDown}>
      <div className="cmdk-dialog">
        <div className="cmdk-input-row">
          <Search size={17} className="muted" />
          <input ref={inputRef} type="text" value={query} onChange={e => setQuery(e.target.value)}
            placeholder="Jump to a tab, agent, service, project, or action…" aria-label="Search commands" />
          <kbd className="small muted">Esc</kbd>
        </div>
        <div ref={listRef} className="cmdk-list" role="listbox">
          {filtered.length ? filtered.map((item, idx) => {
            const showHead = item.group !== lastGroup;
            lastGroup = item.group;
            return (
              <div key={item.id}>
                {showHead && <div className="cmdk-group">{item.group}</div>}
                <button type="button" role="option" aria-selected={idx === active} data-idx={idx}
                  className={cx('cmdk-item', idx === active && 'on')}
                  onMouseEnter={() => setActive(idx)}
                  onClick={() => exec(item)}>
                  <span className="cmdk-ic">{item.icon}</span>
                  <span className="cmdk-txt">
                    <span><Highlight text={item.title} query={query} /></span>
                    {item.sub && <span className="cmdk-sub"><Highlight text={item.sub} query={query} /></span>}
                  </span>
                  {item.badge && <span className="pill nodot">{item.badge}</span>}
                  {idx === active && <CornerDownLeft size={14} className="muted" />}
                </button>
              </div>
            );
          }) : (
            <div className="empty">No matching commands for &ldquo;{query}&rdquo;.</div>
          )}
        </div>
        <div className="cmdk-foot">
          <span><kbd>↑</kbd> <kbd>↓</kbd> navigate · <kbd>Enter</kbd> open · <kbd>Esc</kbd> close</span>
          <span>{filtered.length} item{filtered.length === 1 ? '' : 's'}</span>
        </div>
      </div>
    </div>
  );
}
