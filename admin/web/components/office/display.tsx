import { useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown, ChevronRight, CircleAlert, ExternalLink, Loader2, X } from 'lucide-react';
import { commandWarning, origin, type Department, type Observation, type Projection, type Selection, type Task, type Totals, tokens } from '@/lib/office';
import { type OfficeStatus, linkColors } from '@/lib/officeMap';
import { api } from '@/lib/api';
import { readableError } from '@/lib/officeFeed';

export function duration(ms:number|null|undefined) {
  if(ms==null || !Number.isFinite(ms))return '—';
  if(ms<1000)return Math.round(ms)+' ms';
  const s=Math.floor(ms/1000);
  if(s<60)return s+'s';
  if(s<3600)return Math.floor(s/60)+'m '+(s%60)+'s';
  if(s<86400)return Math.floor(s/3600)+'h '+Math.floor(s%3600/60)+'m';
  return Math.floor(s/86400)+'d '+Math.floor(s%86400/3600)+'h';
}
export const count = (n?:number|null) => n==null?'—':n.toLocaleString('en-US',{maximumFractionDigits:2});
export const percent = (n?:number|null) => n==null?'—':Math.round(n)+'%';
export const money = (n?:number|null) => n==null?'—':n===0?'$0':n<.0001?'<$0.0001':'$'+n.toLocaleString('en-US',{maximumFractionDigits:4});
export const when = (t?:number|null,short=false) => !t?'—':new Date(t).toLocaleString('en-GB',{day:short?undefined:'2-digit',month:short?undefined:'short',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
export const fullDate=(t?:number|null)=>!t?'—':new Date(t).toLocaleString();
export const displayStatus=(s:string)=>s==='unknown'?'Unavailable':s[0].toUpperCase()+s.slice(1);
export const nameOf=(p:Projection,id:string)=>p.departments.find(d=>d.id===id)?.short || id;
export const prettyTeamNames=(p:Projection,ids:string[])=>ids.map(k=>nameOf(p,k)).join(', ') || 'Unclassified';
export const evidence=(e:Observation)=>[e.method==='manual'?'Manual correction':e.method==='recorded'?'Recorded team':e.method==='unclassified'?'Unclassified':'Inferred · '+e.method,
  e.confidence!=null?Math.round(100*e.confidence)+'%':'',...e.evidence].filter(Boolean).join(' · ');

export type Pick=(change:Partial<Selection>,tab?:string)=>void;
export type Context={p:Projection;sel:Selection;pick:Pick;replay:boolean;demo:boolean;historical?:boolean;helpers?:boolean;reload:()=>void;startReplay:(scope?:Partial<Selection>)=>void};
export function Status({value}:{value:OfficeStatus}){
  return <span className={'of-status of-'+value}><i/>{displayStatus(value)}</span>
}
export function Progress({value}:{value?:number|null}){
  return value==null?<span className="of-muted" title="No recorded progress">—</span>:<span className="of-progress"><i><b style={{width:Math.max(0,Math.min(100,value))+'%'}}/></i>{percent(value)}</span>
}
export function Metric({title,value,help}:{title:string;value:ReactNode;help?:string}){
  return <div className="of-metric" title={help}><small>{title}</small><strong>{value}</strong></div>
}
export function Fact({label,children}:{label:string;children?:ReactNode}){
  return <div className="of-fact"><span>{label}</span><strong>{children??'—'}</strong></div>
}
export const NoData=({children='No matching records.'}:{children?:ReactNode})=><div className="of-empty">{children}</div>;
/** Only a well-formed T3 thread URL from the backend is ever turned into a link. */
export const threadHref=(link?:string|null)=>
  typeof link==='string' && /^https:\/\/app\.t3\.codes\/threads\/[\w.-]+\/[\w.%:-]+$/.test(link)?link:undefined;
export function ThreadLink({e}:{e:{thread?:string;link?:string}}){
  if(!e.thread)return <span className="of-muted">No retained thread</span>;
  const label=<code>{e.thread}</code>,href=threadHref(e.link);
  return href
    ? <a className="of-source" title="Open the original T3 thread" href={href} rel="noreferrer noopener" target="_blank">{label}<ExternalLink size={12}/></a>:label;
}
export function Usage({row}:{row:Totals}){
  return <><div className="of-metrics"><Metric title="Input" value={count(row.input)}/><Metric title="Output" value={count(row.output)}/>
    <Metric title="Tokens" value={count(tokens(row))}/><Metric title="Est. cost" value={money(row.cost)}/></div>
    <p className="of-hint">{row.partial?'Partial token coverage. ':''}{row.allocated?'Estimated department allocation from recorded operations. ':''}
      {tokens(row)==null?'Usage not recorded. ':'Recorded usage only. '}{row.cost==null?'Pricing unavailable.':'Costs are estimates in USD.'}</p></>
}
function Correction({e,c}:{e:Observation;c:Context}){
  const [open,setOpen]=useState(false),[pending,setPending]=useState(false),[err,setErr]=useState('');
  const [teams,setTeams]=useState(e.teams);
  const version=useRef(0);
  const attempt=useRef<{key:string;id:string}>();
  function begin(){
    version.current=c.p.events.filter(row=>row.taskId===e.taskId && row.corrects===e.record).at(-1)?.id||0;
    attempt.current=undefined;
    setErr('');setTeams(e.teams);setOpen(true);
  }
  async function save(ids:string[]){
    setPending(true);setErr('');
    try{
      const key=JSON.stringify(ids);
      if(attempt.current?.key!==key){
        const id=Array.from(crypto.getRandomValues(new Uint8Array(16)),v=>v.toString(16).padStart(2,'0')).join('');
        attempt.current={key,id};
      }
      await api('/api/team-tasks/'+encodeURIComponent(e.taskId)+'/classification',{
        method:'PATCH',body:{record:e.record,teams:ids,expected:version.current,requestId:attempt.current.id}
      });
      setOpen(false);c.reload()}
    catch(error){setErr(readableError(error))}finally{setPending(false)}
  }
  if(c.replay || c.demo || e.corrects)return null;
  if(c.historical)return <small>As-of view · switch to a current window to correct departments.</small>;
  return !open?<button className="of-link" onClick={begin}>Correct departments</button>:
  <div className="of-correction">
    <strong>Departments for this operation</strong>
    <div className="of-checks">{c.p.departments.map(d=><label key={d.id}><input type="checkbox" disabled={pending} checked={teams.includes(d.id)} onChange={ev=>setTeams(ev.target.checked?[...teams,d.id]:teams.filter(k=>k!==d.id))}/>{d.short}</label>)}</div>
    {err && <span role="alert">{err} <button onClick={()=>{setOpen(false);c.reload()}}>Reload decision</button></span>}
    <div className="of-line"><button disabled={pending||!teams.length} className="of-primary" onClick={()=>save(teams)}>{pending?<Loader2 size={12}/>:<Check size={12}/>} Save</button>
    <button disabled={pending} onClick={()=>save([])}>Restore rules</button><button onClick={()=>setOpen(false)} aria-label="Cancel"><X size={14}/></button></div>
  </div>
}
export function EventCard({e,c,expanded=false}:{e:Observation;c:Context;expanded?:boolean}){
  const [open,setOpen]=useState(expanded);
  return <article className={'of-event of-'+e.status}>
    <button className="of-event-title" aria-expanded={open} onClick={()=>setOpen(!open)}>
      <span className="of-event-dot"/><span><strong>{e.summary}</strong><small>{when(e.at,true)} · {e.agent || e.source} · {commandWarning(e)?'Completed with warning · exit '+e.exitCode:displayStatus(e.status)}</small>
        {e.teams.length>0 && <small>{prettyTeamNames(c.p,e.teams)}</small>}</span>
      {open?<ChevronDown size={14}/>:<ChevronRight size={14}/>}
    </button>
    {open && <div className="of-event-detail">
      <button className="of-link" onClick={()=>c.pick({task:e.taskId})}>{e.taskId}</button>
      <Fact label="Recorded">{fullDate(e.at)}</Fact>
      <Fact label="Activity">{e.kind} · {e.event}</Fact>
      {e.by && <Fact label="Assigned by">{e.by}</Fact>}{e.to && <Fact label="To">{e.to}</Fact>}
      {e.thread && <ThreadLink e={e}/>}
      {e.parentThread && <Fact label="Parent thread">{e.parentThread}</Fact>}
      {e.childThread && <Fact label="Child thread">{e.childThread}</Fact>}
      {e.exitCode!=null && <Fact label="Exit code">{e.exitCode}</Fact>}
      {e.tool && <Fact label="Tool">{e.tool}</Fact>}{e.resource && <Fact label="Resource">{e.resource}</Fact>}
      {e.research && <Fact label="Search">{e.queries?.join(' · ') || e.query || 'No public query retained'}</Fact>}
      {e.website && <Fact label="Website"><a href={'https://'+e.website+'/'} target="_blank" rel="noreferrer noopener">{e.website} ↗</a></Fact>}
      {e.memoryCount!=null && <Fact label="Brain">{e.memoryCount} references · {e.memoryKinds?.join(', ')}</Fact>}
      {e.findingCount!=null && <Fact label="Findings">{e.findingCount}</Fact>}
      {(e.provider || e.model) && <Fact label="Model">{[e.provider,e.model].filter(Boolean).join(' · ')}</Fact>}
      {e.duration!=null && <Fact label="Duration">{duration(e.duration)}</Fact>}
      {e.usageBasis && <Fact label="Usage">{count(e.input)} in · {count(e.output)} out · {money(e.cost)} · {e.usageBasis.replaceAll('_',' ')}</Fact>}
      {e.error && <p className="of-warning"><CircleAlert size={12}/> {e.error}</p>}
      {e.result && <p>{e.result}</p>}
      <p className="of-hint">{evidence(e)}</p>
      {e.correlation && <p className="of-hint">Task link · {e.correlation.replaceAll('_',' ')}</p>}
      {e.verified && <p className="of-hint">Receipt verified in WACLI</p>}
      <Correction e={e} c={c}/>
    </div>}
  </article>
}
export function Events({rows,c,empty,expand=false}:{rows:Observation[];c:Context;empty?:string;expand?:boolean}){
  const [limit,setLimit]=useState(35);
  if(!rows.length)return <NoData>{empty}</NoData>;
  return <div className="of-events">{rows.slice(-limit).reverse().map((e,i)=><EventCard key={e.id} e={e} c={c} expanded={expand && i<4}/>)}
    {limit<rows.length && <button className="of-more" onClick={()=>setLimit(limit+50)}>Earlier activity · {rows.length-limit} more</button>}</div>
}
export function TeamTag({team,onClick}:{team:Department;onClick?:()=>void}){
  return <button className="of-tag" onClick={onClick} style={{'--t':team.color} as React.CSSProperties}><i/>{team.short}</button>
}
export function TaskRow({t,c}:{t:Task;c:Context}){
  return <button className="of-item" onClick={()=>c.pick({task:t.id})}><span><small>{[t.project,origin(t)].filter(Boolean).join(' · ')}</small><strong>{t.title}</strong>
    <small>{t.teamIds.length} teams · {t.agentIds.length} agents · {duration(t.duration)}</small></span><Status value={t.status}/></button>
}
export function ConnectionList({edges,c}:{edges:Projection['edges'];c:Context}){
  const [limit,setLimit]=useState(30);
  return edges.length?<>{edges.slice(0,limit).map(edge=><button key={edge.id} className="of-item" onClick={()=>c.pick({task:edge.taskId,edge:edge.id})}>
    <span><strong>{nameOf(c.p,edge.from)} {edge.kind==='shared'?'↔':'→'} {nameOf(c.p,edge.to)}</strong>
    <small>{edge.label}</small><small>{when(edge.at)}{edge.delay!=null?' · '+duration(edge.delay):''}</small></span>
    <i className="of-path" style={{color:linkColors[edge.kind]}}/></button>)}
    {limit<edges.length && <button onClick={()=>setLimit(limit+50)}>Show more connections</button>}</>:<NoData>No recorded connections.</NoData>
}

