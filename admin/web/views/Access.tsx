'use client';
import { useEffect, useState } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import { api } from '@/lib/api';
import { useAdmin } from '@/components/admin';
import { cx } from '@/lib/format';
import { Body, Btn, Empty, Panel, Pill, Stat, useUi } from '@/components/ui';

function cleanDigits(s: string) {
  return s.replace(/[^\d]/g, '');
}

export default function Access() {
  const { setDirty } = useAdmin();
  const { confirm, act, toast } = useUi();
  const [roles, setRoles] = useState<string[]>([]);
  const [selfIds, setSelfIds] = useState<Set<string>>(new Set());
  const [work, setWork] = useState<any>(null);
  const [changed, setChanged] = useState(false);
  const [newNum, setNewNum] = useState('');
  const [newRole, setNewRole] = useState('');
  const [newRouteProj, setNewRouteProj] = useState('');
  const [routeInputs, setRouteInputs] = useState<Record<string, string>>({});
  const [err, setErr] = useState('');

  useEffect(() => {
    api('/api/config').then(({ config, roles }) => {
      const w = structuredClone(config);
      w.roles ||= {};
      w.chatRoutes ||= [];
      setWork(w);
      setRoles(roles);
      setSelfIds(new Set((config.selfIds || []).map(String)));
      setNewRole(w.defaultRole || 'dev');
      const used = new Set((w.chatRoutes || []).map((r: any) => r.project));
      const firstAvail = Object.keys(w.projects || {}).find(p => !used.has(p)) || '';
      setNewRouteProj(firstAvail);
    }).catch(e => setErr(e.message));
  }, []);
  if (err) return <Panel><Empty>{err}</Empty></Panel>;
  if (!work) return <Empty>Loading…</Empty>;

  const def = work.defaultRole || 'dev';
  const edit = (fn: (w: any) => void) => {
    setWork((w: any) => { const n = structuredClone(w); fn(n); return n; });
    setChanged(true);
    setDirty(true);
  };
  const RoleSel = ({ value, onChange }: { value: string; onChange: (v: string) => void }) =>
    <select value={value} onChange={e => onChange(e.target.value)}>{roles.map(r => <option key={r} value={r}>{r}</option>)}</select>;

  const add = () => {
    const n = cleanDigits(newNum);
    if (!/^\d{6,20}$/.test(n)) return toast('Enter the number with country code, digits only (e.g. 12025550123)', 'bad');
    if (work.allowedSenders.map(String).includes(n)) return toast('Already allowed', 'bad');
    edit(w => { w.allowedSenders.push(n); if (newRole !== def) w.roles[n] = newRole; });
    setNewNum('');
  };

  const routes: any[] = work.chatRoutes || [];
  const projectNames = Object.keys(work.projects || {});

  const addRoute = () => {
    const proj = newRouteProj;
    if (!proj) return toast('Choose a project first', 'bad');
    edit(w => {
      w.chatRoutes ||= [];
      w.chatRoutes.push({
        project: proj,
        nameMatch: proj,
        noTrigger: true,
        allowRouteSenders: true,
        planFirst: false,
        role: 'dev',
        senders: (w.selfIds || []).map(String),
        triggerSenders: [],
      });
    });
    const used = new Set([...routes.map((r: any) => r.project), proj]);
    setNewRouteProj(projectNames.find(p => !used.has(p)) || '');
  };

  const addRouteNum = (idx: number, field: 'senders' | 'triggerSenders') => {
    const key = `${idx}:${field}`;
    const n = cleanDigits(routeInputs[key] || '');
    if (!/^\d{6,20}$/.test(n)) return toast('Enter digits only (6–20 digits with country code or LID)', 'bad');
    const r = routes[idx];
    const all = new Set([...(r.senders || []).map(String), ...(r.triggerSenders || []).map(String)]);
    if (all.has(n)) return toast('Number already listed on this project route', 'bad');
    edit(w => {
      const target = w.chatRoutes[idx];
      target[field] ||= [];
      target[field].push(n);
    });
    setRouteInputs(x => ({ ...x, [key]: '' }));
  };

  const save = async () => {
    if (!(await confirm('Save access settings?', 'The bridge restarts (a few seconds). Running T3 tasks resume automatically.', 'Save & restart'))) return;
    const r = await act(() => api('/api/config', { method: 'PUT', body: { config: work, restart: true } }), 'Saved — bridge restarted');
    if (r) { setChanged(false); setDirty(false); }
  };

  const counts = roles.map(r => [r, work.allowedSenders.filter((n: string) => (work.roles[n] || def) === r).length] as const);
  const routeNums = routes.reduce((a: number, r: any) => a + (r.senders || []).length + (r.triggerSenders || []).length, 0);

  return (
    <div className="pg ac-fit">
      <div className="pg-top">
        <div className="grid stats pg-stats">
          <Stat label="Allowed numbers" value={work.allowedSenders.length} sub={counts.map(([r, c]) => `${c} ${r}`).join(' · ')} />
          <Stat label="Group routes" value={routes.length} sub={routes.map((r: any) => r.project).join(' · ') || 'none'} tone={routes.length ? 'info' : ''} />
          <Stat label="Route-only numbers" value={routeNums} sub="allowed only inside their group" />
          <Stat label="Default role" value={def} sub="numbers not listed" />
          <Stat label="Trigger words" value={(work.triggerWords || []).join(', ') || 'dnyan'} />
        </div>
        <div className={cx('pg-actions', changed && 'dirty')}>
          {changed ? <span className="dirty-note">Unsaved changes</span> : <span className="muted small">All changes saved</span>}
          <Btn className="primary" onClick={save}>Save &amp; restart bridge</Btn>
        </div>
      </div>

      <Panel className="ac-people" title="Who can use the bot" right={<span className="muted small pg-note">{work.allowedSenders.length} numbers · role per number</span>}>
        <Body flush>
          <table className="rt">
            <thead><tr><th>Number</th><th>Role</th><th /></tr></thead>
            <tbody>{work.allowedSenders.map((n: string, i: number) => (
              <tr key={n}>
                <td data-label="Number"><strong className="mono">+{n}</strong>{selfIds.has(String(n)) && <Pill tone="info" dot={false} className="ml-2" title="Messages sent from the linked account itself are always treated as admin">linked account</Pill>}</td>
                <td data-label="Role" className="rt-inline">
                  <RoleSel value={work.roles[n] || def} onChange={v => edit(w => { if (v === def) delete w.roles[n]; else w.roles[n] = v; })} />
                  {!work.roles[n] && <span className="muted small ml-1.5">(default)</span>}
                </td>
                <td className="nowrap rt-inline"><button className="btn danger small" onClick={() => edit(w => { w.allowedSenders.splice(i, 1); delete w.roles[n]; })}>Remove</button></td>
              </tr>
            ))}</tbody>
          </table>
        </Body>
        <Body className="nogrow ac-add">
          <div className="toolbar">
            <input type="text" placeholder="e.g. 12025550123" inputMode="numeric" value={newNum} onChange={e => setNewNum(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') add(); }} />
            <RoleSel value={newRole} onChange={setNewRole} />
            <button className="btn" onClick={add}><Plus size={16} />Add number</button>
          </div>
          <details className="muted small ac-help">
            <summary>How roles and LIDs work</summary>
            <p><b>admin</b> runs tasks directly, can undo · <b>dev</b> gets a plan to approve first · <b>ask</b> questions only, no changes. WhatsApp sometimes uses a hidden &quot;LID&quot; id instead of the phone number; the bridge resolves most of them, but if someone is still rejected, check the bridge log for the id it shows and add that too.</p>
          </details>
        </Body>
      </Panel>

      <Panel className="ac-behave" title="Behaviour">
        <Body>
          <div className="form-grid">
            <label>Default role (numbers not listed)<RoleSel value={def} onChange={v => edit(w => { w.defaultRole = v; })} /></label>
            <label>Trigger words (comma separated)
              <input type="text" defaultValue={(work.triggerWords || []).join(', ')} onChange={e => { const v = e.target.value; edit(w => { w.triggerWords = v.split(',').map(s => s.trim()).filter(Boolean); }); }} />
            </label>
            <label className="check"><input type="checkbox" checked={work.planFirstForDev !== false} onChange={e => { const v = e.target.checked; edit(w => { w.planFirstForDev = v; }); }} />Dev role: plan first, then approve</label>
            <label className="check"><input type="checkbox" checked={work.dmNoTrigger !== false} onChange={e => { const v = e.target.checked; edit(w => { w.dmNoTrigger = v; }); }} />Direct messages need no trigger word</label>
          </div>
        </Body>
      </Panel>

      <Panel className="ac-routes" title="Project / group access"
        right={<div className="toolbar ac-route-add">
          <select value={newRouteProj} onChange={e => setNewRouteProj(e.target.value)} aria-label="Project for a new route">
            <option value="">Choose project…</option>
            {projectNames.map(p => <option key={p} value={p}>{p}</option>)}
          </select>
          <Btn className="small" disabled={!newRouteProj} onClick={addRoute}><Plus size={14} /> Add route</Btn>
        </div>}>
        <Body className="cap">
          {!routes.length ? <Empty>No project-specific group routes yet.</Empty> : (
            <div className="ac-route-grid">
              {routes.map((r: any, idx: number) => (
                <div key={`${r.project}-${idx}`} className="prov-card ac-route">
                  <div className="prov-head">
                    <div className="inline-flex items-center gap-2 min-w-0 flex-wrap">
                      <strong>{r.project}</strong>
                      {r.jid ? <Pill tone="ok" dot={false} title={r.jid}>bound</Pill> : <Pill tone="info" dot={false}>auto-bind by group name</Pill>}
                    </div>
                    <button className="btn danger small" onClick={() => edit(w => { w.chatRoutes.splice(idx, 1); })}><Trash2 size={13} /> Remove</button>
                  </div>
                  <div className="form-grid ac-route-form">
                    <label>Group name match (regex)
                      <input type="text" spellCheck={false} placeholder="e.g. project.*support" value={r.nameMatch || ''} onChange={e => { const v = e.target.value; edit(w => { if (v) w.chatRoutes[idx].nameMatch = v; else delete w.chatRoutes[idx].nameMatch; }); }} />
                    </label>
                    <label>Group JID (optional)
                      <input type="text" spellCheck={false} placeholder="120363...@g.us" value={r.jid || ''} onChange={e => { const v = e.target.value.trim(); edit(w => { if (v) w.chatRoutes[idx].jid = v; else delete w.chatRoutes[idx].jid; }); }} />
                    </label>
                    <label>Role for route-only senders
                      <RoleSel value={r.role || def} onChange={v => edit(w => { w.chatRoutes[idx].role = v; })} />
                    </label>
                  </div>
                  <div className="ac-checks">
                    <label className="check">
                      <input type="checkbox" checked={!!r.allowRouteSenders} onChange={e => { const v = e.target.checked; edit(w => { w.chatRoutes[idx].allowRouteSenders = v; }); }} />
                      Allow listed numbers in this group only
                    </label>
                    <label className="check">
                      <input type="checkbox" checked={r.noTrigger !== false} onChange={e => { const v = e.target.checked; edit(w => { w.chatRoutes[idx].noTrigger = v; }); }} />
                      Direct senders need no trigger word
                    </label>
                    <label className="check">
                      <input type="checkbox" checked={r.planFirst !== false} onChange={e => { const v = e.target.checked; edit(w => { w.chatRoutes[idx].planFirst = v; }); }} />
                      Dev role: plan first
                    </label>
                  </div>

                  {(['senders', 'triggerSenders'] as const).map(field => (
                    <div key={field} className="ac-nums">
                      <div className="small muted">{field === 'senders'
                        ? <><b>Direct senders</b> · allowed in this group; no trigger needed if checked above</>
                        : <><b>Trigger-only senders</b> · only when prompting <code>dnyan</code> / <code>@dnyan</code></>}</div>
                      <div className="argchips">
                        {field === 'triggerSenders' && (r.triggerSenders || []).length === 0 && <span className="muted small">None</span>}
                        {(r[field] || []).map((n: string, ni: number) => (
                          <span key={n} className={cx('pchip', field === 'triggerSenders' && 'dim')}>
                            <b className="mono">+{n}</b>
                            <button type="button" className="linkbtn" aria-label={`Remove +${n}`} onClick={() => edit(w => { w.chatRoutes[idx][field].splice(ni, 1); })}><X size={12} /></button>
                          </span>
                        ))}
                      </div>
                      <div className="toolbar">
                        <input type="text" placeholder={field === 'senders' ? 'Add direct number (e.g. 919082299090)' : 'Add trigger-only number (e.g. 918286006325)'} inputMode="numeric"
                          value={routeInputs[`${idx}:${field}`] || ''}
                          onChange={e => setRouteInputs(x => ({ ...x, [`${idx}:${field}`]: e.target.value }))}
                          onKeyDown={e => { if (e.key === 'Enter') addRouteNum(idx, field); }} />
                        <button className="btn small" onClick={() => addRouteNum(idx, field)}><Plus size={14} /> Add</button>
                      </div>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
        </Body>
        <Body className="nogrow ac-foot muted small">Numbers added only to a project route (not in the global list) cannot trigger the bot in DMs or other groups. Save &amp; restart (top right) applies every change on this page.</Body>
      </Panel>
    </div>
  );
}
