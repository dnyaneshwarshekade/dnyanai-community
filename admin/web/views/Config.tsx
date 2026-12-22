'use client';
import { useCallback, useEffect, useState } from 'react';
import Setup from './Setup';
import { api } from '@/lib/api';
import { fmtTime } from '@/lib/format';
import { useAdmin } from '@/components/admin';
import { Body, Btn, Empty, Panel, useUi } from '@/components/ui';

export default function Config() {
  const [advanced, setAdvanced] = useState(false);
  const { setDirty } = useAdmin();
  const { confirm, act, modal, toast } = useUi();
  const [d, setD] = useState<any>(null);
  const [original, setOriginal] = useState('');
  const [text, setText] = useState('');
  const [err, setErr] = useState('');

  const load = useCallback(() => api('/api/config').then(x => {
    const o = JSON.stringify(x.config, null, 2);
    setD(x); setOriginal(o); setText(o); setDirty(false);
  }).catch(e => setErr(e.message)), [setDirty]);
  useEffect(() => { load(); }, [load]);
  if (!advanced) return <div className="overflow-auto"><Setup /><div className="text-center">
    <button className="btn small" onClick={() => { load(); setAdvanced(true); }}>Advanced JSON and backups</button>
  </div></div>;
  if (err) return <Panel><Empty>{err}</Empty></Panel>;
  if (!d) return <Empty>Loading…</Empty>;

  let parseErr = '';
  try { JSON.parse(text); } catch (e: any) { parseErr = e.message; }
  const changed = text !== original;
  const onText = (v: string) => { setText(v); setDirty(v !== original); };

  const save = async () => {
    if (parseErr) return toast('Fix the JSON first', 'bad');
    if (!(await confirm('Save config?', 'A backup is made first, then the bridge restarts. The webhook secret stays as it is unless you replace the •••• value.', 'Save & restart'))) return;
    if (await act(() => api('/api/config', { method: 'PUT', body: { config: JSON.parse(text), restart: true } }), 'Config saved — bridge restarted')) load();
  };

  const lineCount = text.split('\n').length;
  let keyCount = 0;
  if (!parseErr) { try { keyCount = Object.keys(JSON.parse(text) || {}).length; } catch { keyCount = 0; } }

  return (
    <div className="pg cf-fit">
      <Panel className="cf-editor" title="config.json" right={
        <div className="btn-row cf-actions">
          <button className="btn small" disabled={changed} onClick={() => setAdvanced(false)}>Guided settings</button>
          <span className={'small pg-note ' + (parseErr ? 'error' : changed ? 'dirty-note' : 'muted')} title={parseErr || undefined}>
            {parseErr ? 'Invalid JSON: ' + parseErr : changed ? 'Valid JSON · unsaved changes' : 'Valid JSON'}
          </span>
          <button className="btn small" onClick={() => onText(original)} disabled={!changed}>Revert</button>
          <button className="btn small" onClick={() => { if (!parseErr) onText(JSON.stringify(JSON.parse(text), null, 2)); }} disabled={!!parseErr}>Format</button>
          <Btn className="primary small" onClick={save}>Save &amp; restart bridge</Btn>
        </div>
      }>
        <Body className="cf-body">
          <label className="sr-only" htmlFor="cf-text">Bridge config JSON</label>
          <textarea id="cf-text" className="code" spellCheck={false} value={text} onChange={e => onText(e.target.value)}
            onKeyDown={e => {
              if (e.key !== 'Tab') return;
              e.preventDefault();
              const ta = e.currentTarget; ta.setRangeText('  ', ta.selectionStart, ta.selectionEnd, 'end'); onText(ta.value);
            }} />
        </Body>
        <Body className="nogrow cf-foot muted small">
          <span>{lineCount} lines{parseErr ? '' : ` · ${keyCount} top-level keys`}</span>
          <span>Validated on save (numbers, roles, projects). Access and Automation Studio are easier for roles, rules and instructions.</span>
        </Body>
      </Panel>
      <Panel className="cf-backups" title="Backups" right={<span className="muted small">{d.backups.length} · last 20 kept</span>}>
        <Body flush className="table-wrap cap">
          {d.backups.length ? (
            <table className="rt"><tbody>{d.backups.map((b: any) => (
              <tr key={b.name}>
                <td><code className="small cf-name" title={b.name}>{b.name}</code><div className="muted small">{fmtTime(b.mtime)}</div></td>
                <td className="nowrap"><div className="btn-row">
                  <Btn className="small" onClick={async () => {
                    const r: any = await act(() => api('/api/config/backup?name=' + encodeURIComponent(b.name)));
                    if (r) modal(b.name, <pre>{JSON.stringify(r.config, null, 2)}</pre>);
                  }}>View</Btn>
                  <Btn className="small danger" onClick={async () => {
                    if (!(await confirm('Restore backup?', `Replace the current config with ${b.name}? The current one is backed up first, then the bridge restarts.`, 'Restore', true))) return;
                    if (await act(() => api('/api/config/restore', { method: 'POST', body: { name: b.name } }), 'Backup restored — bridge restarted')) load();
                  }}>Restore</Btn>
                </div></td>
              </tr>
            ))}</tbody></table>
          ) : <Empty>No backups yet.</Empty>}
        </Body>
      </Panel>
    </div>
  );
}
