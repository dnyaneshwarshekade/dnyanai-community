'use client';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { ChevronRight, Crosshair, ListTree, Search, Users, X } from 'lucide-react';
import { linkColors, type OfficeMapProps, type OfficeTeam } from '@/lib/officeMap';
import { mountOffice } from './iso/controller';
import { agentHit, edgeHit, teamDetail, teamHit, type Hit } from './iso/geometry';
import { accent, statusColor } from './iso/art';
import styles from './iso/office2d.module.css';

const directory='*';

export default function Office2D(p:OfficeMapProps) {
  const canvas=useRef<HTMLCanvasElement>(null);
  const viewport=useRef<HTMLDivElement>(null);
  const tooltip=useRef<HTMLDivElement>(null);
  const directoryButton=useRef<HTMLButtonElement>(null);
  const panelEl=useRef<HTMLDivElement>(null);
  const controls=useRef(new Map<string,HTMLDivElement>());
  const office=useRef<ReturnType<typeof mountOffice>|null>(null);
  const [panel,setPanel]=useState('');
  const [error,setError]=useState('');
  const [query,setQuery]=useState('');
  const id=useId();
  const team=p.teams.find(t=>t.id===panel);
  const visible=!!team||panel===directory;
  const handlers=useRef<(hit:Hit)=>void>(()=>{});

  function toggle(key:string){
    setQuery('');
    setPanel(current=>current===key?'':key);
  }

  function close(restoreFocus=false){
    setPanel('');
    setQuery('');
    if(restoreFocus){
      const button=controls.current.get(panel)?.lastElementChild as HTMLButtonElement|undefined;
      (button&&!button.parentElement?.hidden?button:directoryButton.current)?.focus({preventScroll:true});
    }
  }
  function select(hit:Hit){
    if(hit.kind==='toggle'){toggle(hit.id);return}
    close();
    if(hit.kind==='agent')p.onAgent(hit.id);
    else if(hit.kind==='edge')p.onEdge(hit.id);
    else p.onTeam(hit.id);
  }

  useLayoutEffect(()=>{
    handlers.current=select;
  });
  useLayoutEffect(()=>{
    try {
      const instance=mountOffice({
        canvas:canvas.current,viewport:viewport.current,tooltip:tooltip.current,controls:controls.current,
      },p,hit=>handlers.current(hit),setError);
      office.current=instance;
      p.actionRef.current=instance.action;
      return ()=>{
        if(p.actionRef.current===instance.action)p.actionRef.current=null;
        instance.dispose();
        office.current=null;
      };
    } catch {
      setError('Canvas 2D is unavailable. Open the office directory or switch to the table.');
    }
  },[p.actionRef]);
  useLayoutEffect(()=>{
    office.current?.update(p,team?.id||'');
  },[p,team]);
  useEffect(()=>{
    if(panel&&!visible)close();
    else if(visible)panelEl.current?.focus({preventScroll:true});
  },[panel,visible]);

  const matches=(...values:string[])=>values.join(' ').toLowerCase().includes(query.trim().toLowerCase());
  const name=(id:string)=>p.teams.find(t=>t.id===id)?.short||id;
  const people=visible?p.agents.filter(a=>(!team||team.id===a.teamId)&&matches(a.name,a.id,a.taskId,a.status,a.activity,name(a.teamId))):[];
  const edges=visible&&p.connections?p.edges.filter(e=>(!team||team.id===e.from||team.id===e.to)&&matches(name(e.from),name(e.to),e.kind,e.label,e.participants||'')):[];
  const departments=visible&&!team?p.teams.filter(t=>matches(t.name,t.id,t.short,t.status)):[];
  const teamTitle=(t:OfficeTeam)=>t.name+' · '+teamDetail(t);
  return <div className={styles.office} role="region" aria-label="Isometric team office"
    onKeyDown={e=>{
      if(e.key==='Escape'&&visible){
        e.preventDefault();e.stopPropagation();close(true);
      }
    }}>
    <div className={styles.viewport} ref={viewport} aria-label="Office floor">
      <canvas tabIndex={0} ref={canvas} role="img" aria-label="Isometric office map" aria-describedby={id+'-help'} />
      <span className={styles.reader} id={id+'-help'}>Drag or use arrow keys to pan. Pinch, scroll, or press plus or minus to zoom.
        Press R to rotate and 0 to fit. Tab to a department, or open the directory for all employees and connections.</span>
      {p.labels&&p.teams.map(t=>
        <div key={t.id} className={styles.hotspot}
          ref={el=>{if(el)controls.current.set(t.id,el);else controls.current.delete(t.id)}}>
          <button type="button" aria-label={teamTitle(t)} aria-pressed={p.selectedTeam===t.id}
            onClick={e=>{if(!e.detail)select(teamHit(t))}}/>
          <button type="button" aria-label={(panel===t.id?'Collapse ':'Expand ')+t.name}
            aria-expanded={panel===t.id} aria-controls={panel===t.id?id+'-panel':undefined}
            onClick={e=>{if(!e.detail)toggle(t.id)}}/>
        </div>
      )}
      <div className={styles.tip} ref={tooltip} role="tooltip" hidden><strong/><span/></div>
    </div>

    <button type="button" className={styles.directory} title="Office directory" ref={directoryButton}
      aria-label="Office directory" aria-controls={panel===directory?id+'-panel':undefined}
      aria-expanded={panel===directory} onClick={()=>toggle(directory)}><ListTree size={16}/><span>Directory</span></button>
    {error&&<div className={styles.warning} role="status">{error}</div>}
    {visible&&<div className={styles.panel} tabIndex={-1} id={id+'-panel'} ref={panelEl}
        role="region" aria-label={team?team.name+' roster':'Office directory'}>
      <div className={styles.panelHead}>
        <strong>{team?team.name:'Office directory'}</strong>
        {team&&<button type="button" title="Fit department" aria-label={'Fit '+team.name}
          onClick={()=>{office.current?.focus([team.id]);close()}}><Crosshair size={15}/></button>}
        <button type="button" title="Close directory" aria-label="Close directory" onClick={()=>close(true)}><X size={16}/></button>
      </div>
      {team&&<button type="button" className={styles.overview} onClick={()=>select(teamHit(team))}>
        <span>{teamDetail(team)}</span><ChevronRight size={14}/></button>}
      <label className={styles.find}>
        <Search size={13}/>
        <input value={query} type="search" aria-label={team?'Search this department':'Search office directory'}
          placeholder={team?'Search employees and links':'Find a team, employee or link'} onChange={e=>setQuery(e.target.value)}/>
      </label>
      <div className={styles.results}>
        {departments.length>0&&<>
          <h4>Departments · {departments.length}</h4>
          {departments.map(t=><div className={styles.row} key={t.id}>
            <button type="button" className={styles.item} onClick={()=>select(teamHit(t))} aria-pressed={p.selectedTeam===t.id}>
              <i style={{background:accent(t.color)}}/><span>{t.short}<small>{teamDetail(t)}</small></span>
            </button>
            <button type="button" onClick={()=>toggle(t.id)} title="Show roster" aria-label={'Show roster for '+t.name}><Users size={14}/></button>
          </div>)}
        </>}
        {(people.length>0||team)&&<>
          <h4>Employees · {people.length}</h4>
          {people.map(a=><button type="button" className={styles.item} key={a.id} aria-pressed={p.selectedAgent===a.id}
            onClick={()=>select(agentHit(a))}>
            <i style={{background:statusColor[a.status]}}/>
            <span>{a.name}<small>{name(a.teamId)} · {a.status}{a.activity!=='idle'&&a.status==='running'?' · '+a.activity:''}</small>
              <small>{a.taskId}</small></span>
          </button>)}
          {!people.length&&<p>{query?'No matching employee.':'No one placed here in this view. Select the department to inspect its recorded work.'}</p>}
        </>}
        {edges.length>0&&<>
          <h4>Connections · {edges.length}</h4>
          <p>Lines follow visible participants. Select a record to inspect its task.</p>
          {edges.map(e=><button type="button" key={e.id} className={styles.item} aria-pressed={p.selectedEdge===e.id}
            onClick={()=>select(edgeHit(e))}>
            <i style={{background:linkColors[e.kind]}}/>
            <span>{name(e.from)}{e.kind==='shared'?' ↔ ':' → '}{name(e.to)}
              <small>{e.label}</small><small>{edgeHit(e).detail}</small></span>
          </button>)}
        </>}
        {!team&&!people.length&&!edges.length&&!departments.length&&<p>No matches in this view.</p>}
      </div>
    </div>}
  </div>;
}
