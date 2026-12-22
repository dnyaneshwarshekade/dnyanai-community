'use client';
import { useEffect, useMemo, useState } from 'react';
import dynamic from 'next/dynamic';
import { Box, LayoutGrid, List, ChevronRight } from 'lucide-react';
import {
  KIND_COLOR,
  projectColor,
  topicColor,
  type BrainMap,
  type ColorBy,
  type Fire,
} from '@/components/Brain3D';
import './brain-explorer.css';

const Scene = dynamic(() => import('@/components/Brain3D'), {
  ssr: false,
  loading: () => <p role="status">Preparing 3D…</p>,
});
const modes = [
  ['2d', '2D overview', LayoutGrid],
  ['3d', '3D map', Box],
  ['list', 'List', List],
] as const;
type Mode = (typeof modes)[number][0];
const fields = ['topic', 'project', 'kind'] as const;
const names = { topic: 'Topic', project: 'Project', kind: 'Type' };
const empty = { topic: '', project: '', kind: '' };
const pageSize = 30;
const date = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const when = (ts: number) => (ts ? date.format(ts * 1000) : 'Unknown date');
const number = (n: number) => n.toLocaleString();
const cleanKinds = new Set<string>();

export function BrainExplorer({
  map,
  fire,
  focus,
  selected,
  onSelect,
}: {
  map: BrainMap;
  fire: Fire | null;
  focus: { id: number; key: number } | null;
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  const [mode, setMode] = useState<Mode>('2d');
  const [group, setGroup] = useState<ColorBy>('topic');
  const [filters, setFilters] = useState(empty);
  const [text, setText] = useState('');
  const [page, setPage] = useState(0);
  const [drill, setDrill] = useState<{ field: ColorBy; previous: string } | null>(null);
  const [notice, setNotice] = useState('');
  const n = map.nodes;
  const labels = useMemo(
    () => ({ topic: map.topics.map((t) => t.label), project: map.projects, kind: map.kinds }),
    [map],
  );
  const label = (field: ColorBy, i: number) => labels[field][i] || 'Unassigned';
  const color = (i: number) =>
    group === 'topic'
      ? topicColor(i)
      : group === 'project'
        ? projectColor(i)
        : KIND_COLOR[map.kinds[i]] || KIND_COLOR.other;
  const matches = useMemo(() => {
    const q = text.trim().toLowerCase();
    return n.id
      .map((_, i) => i)
      .filter(
        (i) =>
          fields.every((f) => filters[f] === '' || String(n[f][i]) === filters[f]) &&
          (!q || (n.title[i] || '').toLowerCase().includes(q)),
      )
      .sort((a, b) => n.ts[b] - n.ts[a]);
  }, [n, filters, text]);
  const groups = useMemo(() => {
    const buckets = new Map<number, number[]>();
    for (const i of matches) {
      const key = n[group][i];
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key)!.push(i);
    }
    return [...buckets].sort((a, b) => b[1].length - a[1].length);
  }, [matches, group, n]);
  const visible = useMemo(() => new Set(matches), [matches]);
  const change = (next: Mode) => {
    setMode(next);
    setNotice('');
    setPage(0);
  };
  const reset = () => {
    setFilters(empty);
    setText('');
    setPage(0);
    setDrill(null);
  };
  const filter = (field: ColorBy, value: string) => {
    setFilters((f) => ({ ...f, [field]: value }));
    setPage(0);
    setDrill(null);
  };
  const openGroup = (field: ColorBy, index: number) => {
    filter(field, String(index));
    setDrill({ field, previous: filters[field] });
    change('list');
  };
  useEffect(() => {
    if (!focus) return;
    const i = map.topics.findIndex((t) => t.id === focus.id);
    if (i < 0) return;
    setText('');
    setFilters({ ...empty, topic: String(i) });
    setPage(0);
    setDrill({ field: 'topic', previous: '' });
    setMode((m) => (m === '3d' ? m : 'list'));
  }, [focus?.key]); // eslint-disable-line react-hooks/exhaustive-deps
  const current = Math.min(page, Math.max(0, Math.ceil(matches.length / pageSize) - 1));
  const offset = current * pageSize;
  return (
    <div className="bx">
      <div className="bx-controls">
        <div role="group" className="seg" aria-label="Memory view">
          {modes.map(([key, title, Icon]) => (
            <button
              key={key}
              type="button"
              aria-pressed={mode === key}
              className={mode === key ? 'on' : ''}
              onClick={() => {
                if (key === '2d' && drill) filter(drill.field, drill.previous);
                change(key);
              }}
            >
              <Icon size={14} />
              {title}
            </button>
          ))}
        </div>
        {mode !== 'list' && (
          <label>
            {mode === '2d' ? 'Group' : 'Color'} by{' '}
            <select value={group} onChange={(e) => setGroup(e.target.value as ColorBy)}>
              {fields.map((f) => (
                <option key={f} value={f}>
                  {names[f]}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <div className="bx-filters">
        {fields.map((f) => (
          <select
            key={f}
            aria-label={'Filter by ' + names[f]}
            value={filters[f]}
            onChange={(e) => filter(f, e.target.value)}
          >
            <option value="">All {names[f].toLowerCase()}s</option>
            {labels[f]
              .map((v, i) => ({ v, i }))
              .sort((a, b) => a.v.localeCompare(b.v))
              .map(({ i }) => (
                <option key={i} value={i}>
                  {label(f, i)}
                </option>
              ))}
          </select>
        ))}
        <button
          type="button"
          className="btn ghost small"
          onClick={reset}
          disabled={!text && !Object.values(filters).some(Boolean)}
        >
          Clear
        </button>
      </div>
      <div className="bx-meta">
        <span role="status">
          {number(matches.length)} of {number(n.id.length)} memories
        </span>
        {mode === 'list' ? (
          <input
            type="search"
            value={text}
            aria-label="Filter titles"
            placeholder="Filter titles…"
            onChange={(e) => {
              setText(e.target.value);
              setPage(0);
            }}
          />
        ) : text ? (
          <button className="btn small" onClick={() => setText('')}>
            Title filter ×
          </button>
        ) : (
          <span>
            {mode === '2d' ? 'Choose a group to see its memories' : 'Drag to rotate · Select a point to inspect'}
          </span>
        )}
      </div>
      {notice && <div role="status">{notice}</div>}
      {!matches.length ? (
        <div className="bx-empty">
          <strong>No matching memories</strong>
          <button className="btn" onClick={reset}>
            Clear filters
          </button>
        </div>
      ) : mode === '3d' ? (
        <Scene
          map={map}
          colorBy={group}
          hiddenKinds={cleanKinds}
          visible={visible}
          fire={fire}
          focusTopic={focus}
          selectedId={selected}
          onSelect={onSelect}
          onFallback={() => {
            change('list');
            setNotice('3D is unavailable. You can still browse every matching memory.');
          }}
        />
      ) : mode === '2d' ? (
        <div className="bx-grid" key={group}>
          {groups.map(([id, items]) => {
            const share = (100 * items.length) / matches.length;
            return (
              <button type="button" key={id} className="bx-card" onClick={() => openGroup(group, id)}>
                <span>
                  <i style={{ background: color(id) }} />
                  {label(group, id)}
                  <ChevronRight size={15} />
                </span>
                <b>
                  {number(items.length)} <small>{share < 1 ? '<1' : Math.round(share)}%</small>
                </b>
                <span className="bx-track">
                  <span style={{ background: color(id), width: share + '%' }} />
                </span>
                <small>Latest · {when(n.ts[items[0]])}</small>
              </button>
            );
          })}
        </div>
      ) : (
        <>
          <div className="bx-list" key={current + '|' + text + JSON.stringify(filters)}>
            {matches.slice(offset, offset + pageSize).map((i) => (
              <button
                type="button"
                key={n.id[i]}
                aria-pressed={selected === n.id[i]}
                onClick={() => onSelect(n.id[i])}
              >
                <span>{n.title[i] || 'Untitled memory'}</span>
                <small>
                  {[label('project', n.project[i]), label('kind', n.kind[i]), when(n.ts[i])].join(' · ')}
                </small>
              </button>
            ))}
          </div>
          {matches.length > pageSize && (
            <div className="bx-pages">
              <button className="btn small" disabled={!current} onClick={() => setPage(current - 1)}>
                Previous
              </button>
              <span>
                {offset + 1}–{Math.min(offset + pageSize, matches.length)}
              </span>
              <button
                className="btn small"
                disabled={offset + pageSize >= matches.length}
                onClick={() => setPage(current + 1)}
              >
                Next
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
