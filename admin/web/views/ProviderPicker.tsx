'use client';
import { useEffect, useState } from 'react';
export type Sel = { provider: string; model: string; options?: string[]; label?: string };
export type MC = {
  instances: { id: string; driver: string; label: string; enabled: boolean }[];
  models: Record<
    string,
    {
      slug: string;
      name: string;
      status: string;
      options: { id: string; label: string; values: string[]; def: string | null }[];
    }[]
  >;
};
const OTHER = '__other__';
export function Picker({
  value,
  onChange,
  catalog,
  title,
}: {
  value: Sel;
  onChange: (s: Sel) => void;
  catalog: MC;
  title: string;
}) {
  const insts = catalog.instances;
  const knownInst = insts.some((i) => i.id === value.provider);
  const [modelQuery, setModelQuery] = useState('');
  const [customP, setCustomP] = useState(!!value.provider && !knownInst);
  const models = Object.hasOwn(catalog.models, value.provider) ? catalog.models[value.provider] : [];
  useEffect(() => {
    if (value.provider && !knownInst) setCustomP(true);
    if (value.model && !models.some((m) => m.slug === value.model)) setCustomM(true);
  }, [value.provider, value.model]);
  const knownModel = models.some((m) => m.slug === value.model);
  const [customM, setCustomM] = useState(!!value.model && !knownModel);
  const model = models.find((m) => m.slug === value.model);
  const desc = model?.options || [];
  const opts = Object.fromEntries(
    (value.options || []).map((o) => {
      const [k, ...v] = o.split('=');
      return [k, v.join('=')];
    }),
  );
  const extra = (value.options || []).filter((o) => !desc.some((d) => o.startsWith(d.id + '=')));
  const [raw, setRaw] = useState(extra.join(', '));
  const serialized = extra.join(', ');
  useEffect(() => {
    if (
      raw
        .split(/[,\s]+/)
        .filter(Boolean)
        .join(', ') !== serialized
    )
      setRaw(serialized);
  }, [serialized]);
  const setOpt = (k: string, v: string) => {
    const n = { ...opts };
    if (v) n[k] = v;
    else delete n[k];
    onChange({ ...value, options: Object.entries(n).map(([a, b]) => `${a}=${b}`) });
  };
  function compatible(next: typeof desc) {
    return (value.options || []).filter((option) => {
      const [key, val] = option.split('=');
      const setting = next.find((d) => d.id === key);
      if (!setting) return !desc.some((d) => d.id === key);
      return !setting.values.length || setting.values.includes(val);
    });
  }
  const pickProvider = (p: string) => {
    setModelQuery('');
    if (p === OTHER) {
      setCustomP(true);
      setCustomM(true);
      onChange({ ...value, provider: '', model: '' });
      return;
    }
    setCustomP(false);
    const ms = catalog.models[p] || [];
    const keep = ms.some((m) => m.slug === value.model);
    setCustomM(false);
    const nm = keep ? value.model : ms[0]?.slug || '';
    const nd = ms.find((m) => m.slug === nm)?.options || [];
    onChange({ ...value, provider: p, model: nm, options: compatible(nd) });
  };
  const pickModel = (m: string) => {
    setModelQuery('');
    if (m === OTHER) {
      setCustomM(true);
      onChange({ ...value, model: '' });
      return;
    }
    setCustomM(false);
    const nd = models.find((x) => x.slug === m)?.options || [];
    onChange({ ...value, model: m, options: compatible(nd) });
  };
  const filtered = models.filter(
    (m) =>
      m.slug === value.model || (m.name + ' ' + m.slug).toLowerCase().includes(modelQuery.trim().toLowerCase()),
  );
  const groups: [string, typeof models][] = [
    ['Current', filtered.filter((m) => m.status !== 'legacy')],
    ['Legacy', filtered.filter((m) => m.status === 'legacy')],
  ];
  return (
    <div className="ppicker">
      <span className="ppicker-title">{title}</span>
      <label>
        Provider
        {customP ? (
          <span className="pp-custom">
            <input
              type="text"
              autoFocus
              value={value.provider}
              placeholder="instance id"
              spellCheck={false}
              onChange={(e) => onChange({ ...value, provider: e.target.value.trim() })}
            />
            <button
              className="btn ghost small"
              onClick={() => pickProvider(insts.find((i) => i.enabled)?.id || 'claudeAgent')}
            >
              List
            </button>
          </span>
        ) : (
          <select value={value.provider} onChange={(e) => pickProvider(e.target.value)}>
            {!value.provider && <option value="">Choose…</option>}
            {insts.map((i) => (
              <option key={i.id} value={i.id} disabled={!i.enabled} title={i.id}>
                {i.label && i.label !== i.id ? i.label + ' · ' : ''}
                {i.id}
                {i.enabled ? '' : ' (off)'}
              </option>
            ))}
            <option value={OTHER}>Other…</option>
          </select>
        )}
      </label>
      <label>
        Model
        {customM || customP ? (
          <span className="pp-custom">
            <input
              type="text"
              value={value.model}
              placeholder="model slug"
              spellCheck={false}
              onChange={(e) => onChange({ ...value, model: e.target.value.trim() })}
            />
            {!customP && models.length > 0 && (
              <button className="btn ghost small" onClick={() => pickModel(models[0].slug)}>
                List
              </button>
            )}
          </span>
        ) : (
          <select value={value.model} onChange={(e) => pickModel(e.target.value)} disabled={!value.provider}>
            {!value.model && <option value="">Choose…</option>}
            {groups
              .filter(([, l]) => l.length)
              .map(([g, l]) => (
                <optgroup key={g} label={g}>
                  {l.map((m) => (
                    <option key={m.slug} value={m.slug}>
                      {m.name !== m.slug ? m.name : m.slug}
                      {m.status === 'in use' ? ' ✓' : ''}
                    </option>
                  ))}
                </optgroup>
              ))}
            <option value={OTHER}>Other…</option>
          </select>
        )}
      </label>
      {models.length > 7 && !customM && !customP && (
        <input
          className="pr-filter"
          type="search"
          aria-label={'Search ' + title + ' models'}
          value={modelQuery}
          placeholder="Filter by name or ID"
          onChange={(e) => setModelQuery(e.target.value)}
        />
      )}
      <details className="pr-options">
        <summary>Model options · {value.options?.length || 'Default'}</summary>
        <div>
          {desc.map((d) => (
            <label key={d.id}>
              {d.label}
              <select value={opts[d.id] || ''} onChange={(e) => setOpt(d.id, e.target.value)}>
                <option value="">Default{d.def ? ` (${d.def})` : ''}</option>
                {opts[d.id] && d.values.length > 0 && !d.values.includes(opts[d.id]) && (
                  <option value={opts[d.id]}>{opts[d.id]} (custom)</option>
                )}
                {(d.values.length ? d.values : ['true', 'false']).map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
          ))}
          <label>
            {desc.length ? 'More options' : 'Options'}
            <input
              type="text"
              autoComplete="off"
              placeholder={value.provider.startsWith('antigravity') ? 'thought_level=low' : 'key=value'}
              value={raw}
              spellCheck={false}
              onChange={(e) => {
                setRaw(e.target.value);
                const kept = (value.options || []).filter((o) => desc.some((d) => o.startsWith(d.id + '=')));
                onChange({ ...value, options: [...kept, ...e.target.value.split(/[,\s]+/).filter(Boolean)] });
              }}
            />
          </label>
          <small>Use key=value pairs separated by commas. Leave blank for the model defaults.</small>
        </div>
      </details>
    </div>
  );
}
