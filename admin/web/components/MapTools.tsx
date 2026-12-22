'use client';
import { useState } from 'react';
import { Search, Settings2, X } from 'lucide-react';
import { connections, type Graph, type MapOptions } from '@/lib/mapGraph';

export type CameraAction = 'save' | 'restore' | 'png' | 'fit' | 'in' | 'out';
export type MapControls = {
  clock: number;
  tracing:boolean;
  options: MapOptions;
  manual: () => void;
  camera: { current: ((action: CameraAction) => void) | null };
};

export default function MapTools({
  source,
  graph,
  root,
  jump,
  filter,
  project,
  direction,
  change,
  options,
  update,
  is3d,
  action,
  stamp,
}: {
  source: Graph;
  graph: Graph;
  root: string;
  jump: (key: string) => void;
  filter: string;
  project: string;
  direction: string;
  change: (filter: string, project: string, direction: string) => void;
  options: MapOptions;
  update: (patch: Partial<MapOptions>) => void;
  is3d: boolean;
  action: (a: CameraAction) => void;
  stamp: string;
}) {
  const [panel, setPanel] = useState('');
  const [query, setQuery] = useState('');
  const [baseline, setBaseline] = useState<{ stamp: string; edges: ReturnType<typeof connections> } | null>(null);
  const nodes = [
    ...source.agents.map((a) => ({
      id: 'a:' + a.threadId,
      name: a.title,
      detail: [a.project, a.status].join(' · '),
    })),
    ...source.targets.map((t) => ({
      id: 't:' + t.id,
      name: t.label,
      detail: t.kind + ' · ' + t.count + ' calls',
    })),
  ];
  const edges = panel === 'Inspect' ? connections(graph) : [];
  const old = new Map(baseline?.edges.map((e) => [e.id, e]));
  const current = new Set(edges.map((e) => e.id));
  const changes = baseline && panel === 'Inspect'
    ? [
        ...edges
          .filter((e) => old.get(e.id)?.count !== e.count)
          .map((e) => ({
            label: e.label,
            value: old.has(e.id) ? old.get(e.id).count + ' → ' + e.count : 'Added',
          })),
        ...baseline.edges.filter((e) => !current.has(e.id)).map((e) => ({ label: e.label, value: 'Removed' })),
      ]
    : [];
  const toggle = (name: string) => setPanel(panel === name ? '' : name);
  const matches = nodes.filter((n) => (n.name + ' ' + n.detail).toLowerCase().includes(query.toLowerCase()));
  return (
    <div
      className="map-tools-menu"
      onKeyDown={(e) => {
        if (e.key === 'Escape') setPanel('');
      }}
    >
      <button className="btn small" aria-expanded={panel === 'Find'} onClick={() => toggle('Find')}>
        <Search size={14} /> Find
      </button>
      <button className="btn small" aria-expanded={panel === 'Inspect'} onClick={() => toggle('Inspect')}>
        Connections {graph.links.length + graph.agentLinks.length}
      </button>
      <button className="btn small" aria-expanded={panel === 'Settings'} onClick={() => toggle('Settings')}>
        <Settings2 size={14} /> {filter || project || direction ? 'Filtered' : 'Options'}
      </button>
      {panel && (
        <section className="map-drawer" aria-label={panel}>
          <header>
            <strong>{panel}</strong>
            <button aria-label="Close tools" className="btn small icon" onClick={() => setPanel('')}>
              <X size={15} />
            </button>
          </header>
          {panel === 'Find' && (
            <>
              <input
                autoFocus
                type="search"
                placeholder="Search agents, projects or resources"
                aria-label="Search nodes"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              {!matches.length && <p>No matching nodes</p>}
              {matches.map((n) => (
                <button
                  className="map-row"
                  key={n.id}
                  aria-pressed={root === n.id}
                  onClick={() => {
                    change('', '', '');
                    jump(n.id);
                    setPanel('');
                  }}
                >
                  {n.name}
                  <small>{n.detail}</small>
                </button>
              ))}
            </>
          )}
          {panel === 'Inspect' && (
            <>
              <strong>{nodes.find((n) => n.id === root)?.name || 'Visible graph'}</strong>
              <label>
                Trace
                <select
                  value={direction}
                  disabled={!root}
                  onChange={(e) => change(filter, project, e.target.value)}
                >
                  <option value="">Direct connections</option>
                  <option value="up">Upstream</option>
                  <option value="down" disabled={root.startsWith('t:')}>
                    Downstream
                  </option>
                  <option value="both">Both directions</option>
                </select>
              </label>
              {!root && <small>Select a node to trace its dependencies.</small>}
              <button className="btn small" onClick={() => setBaseline({ stamp, edges })}>
                {baseline ? 'Replace baseline' : 'Capture baseline'}
              </button>
              {baseline && (
                <details open>
                  <summary>
                    {changes.length} changes since {baseline.stamp}
                  </summary>
                  {changes.map((c, i) => (
                    <p key={i}>
                      {c.label} · {c.value}
                    </p>
                  ))}
                  <button className="btn small" onClick={() => setBaseline(null)}>
                    Clear comparison
                  </button>
                </details>
              )}
              {edges
                .filter((l) => direction || !root || l.from === root || l.to === root)
                .map((l) => (
                  <div className="map-edge" key={l.id}>
                    {l.label}
                    <small>
                      {l.rel} {l.lastAt && ' · ' + l.count + ' calls · ' + new Date(l.lastAt).toLocaleString()}
                    </small>
                    <button onClick={() => jump(l.from)}>Source</button>{' '}
                    <button
                      onClick={() => {
                        if (l.to.startsWith('t:') && direction === 'down') change(filter, project, 'up');
                        jump(l.to);
                      }}
                    >
                      Destination
                    </button>
                  </div>
                ))}
            </>
          )}
          {panel === 'Settings' && (
            <>
              <label>
                Group idle agents by project (Quantum)
                <input
                  type="checkbox"
                  checked={options.cluster}
                  onChange={() => update({ cluster: !options.cluster })}
                />
              </label>
              <label>
                Activity
                <select value={filter} onChange={(e) => change(e.target.value, project, direction)}>
                  <option value="">All agents</option>
                  <option value="active">Active only</option>
                  <option value="errors">Agents with errors</option>
                </select>
              </label>
              <label>
                Project
                <select value={project} onChange={(e) => change(filter, e.target.value, direction)}>
                  <option value="">All projects</option>
                  {Array.from(new Set<string>(source.agents.map((a) => a.project).filter(Boolean))).map((p) => (
                    <option key={p}>{p}</option>
                  ))}
                </select>
              </label>
              <button className="btn small" onClick={() => change('', '', '')}>
                Clear filters and trace
              </button>
              {is3d && (
                <>
                  <label>
                    Label density
                    <select
                      value={options.labels}
                      onChange={(e) => update({ labels: e.target.value as MapOptions['labels'] })}
                    >
                      {['Sparse', 'Auto', 'Detailed'].map((x) => (
                        <option key={x}>{x}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Graphics
                    <select
                      value={options.quality}
                      onChange={(e) => update({ quality: e.target.value as MapOptions['quality'] })}
                    >
                      {['Adaptive', 'Low', 'High'].map((x) => (
                        <option key={x}>{x}</option>
                      ))}
                    </select>
                  </label>
                  {(['effects', 'heat', 'trails'] as const).map((k, i) => (
                    <label key={k}>
                      {['Decorative effects', 'Activity heatmap', 'Activity trails · fade over time'][i]}
                      <input type="checkbox" checked={options[k]} onChange={() => update({ [k]: !options[k] })} />
                    </label>
                  ))}
                  {options.heat && <small>Blue → yellow → red shows increasing activity volume.</small>}
                  <div>
                    {(['save', 'restore', 'png'] as const).map((k, i) => (
                      <button key={k} className="btn small" onClick={() => action(k)}>
                        {['Save view', 'Restore view', 'Export PNG'][i]}
                      </button>
                    ))}
                  </div>
                  <small>
                    Drag to orbit, scroll to zoom. Double-click empty space to fit. Use Find for keyboard
                    selection.
                  </small>
                </>
              )}
            </>
          )}
        </section>
      )}
    </div>
  );
}
