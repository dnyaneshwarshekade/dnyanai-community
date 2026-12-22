'use client';
import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowUpRight, ChevronRight, CircleAlert, Clock3, History, List, Network, Radio, X } from 'lucide-react';
import { commandWarning, origin, active, blank, blocked, distinct, group, latest, tokens, type Employee, type Observation, type Task, type DepartmentRow, type Selection } from '@/lib/office';
import { criticalPaths } from '@/lib/officeAnalysis';
import { type Context, ConnectionList, EventCard, Events, Fact, Metric, NoData, Progress, Status, TaskRow, TeamTag, ThreadLink, Usage, count, duration, fullDate, nameOf, prettyTeamNames, when } from './display';

const taskTabs=['Overview','Teams','Agents','Threads','Research','Resources','Activity timeline','Dependencies','Errors and blockers','Token usage','Documents','Final resolution','Replay'];
const teamTabs=['Overview','Tasks','Agents','Threads','Research','Resources','Activity timeline','Dependencies','Errors and blockers','Token usage','Documents','Final resolution','Replay'];
const personTabs=teamTabs.filter(x=>x!=='Agents');
const homeTabs=['Tasks','Activity','Departments','Connections','Alerts'];
function Tabs({items,value,pick}:{items:string[];value:string;pick:(name:string)=>void}){
  const tabBar=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    const bar=tabBar.current;
    const selected=bar?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
    if(!bar || !selected)return;
    if(selected.offsetLeft<bar.scrollLeft || selected.offsetLeft+selected.offsetWidth>bar.scrollLeft+bar.clientWidth)
      bar.scrollLeft=selected.offsetLeft-10;
  },[value,items]);
  const tabs=<div ref={tabBar} className="of-tabs" role="group" aria-label="Inspector sections">{items.map(k=>
    <button key={k} aria-pressed={k===value} onClick={()=>pick(k)}>{k}</button>)}</div>;
  return items.length<=5?tabs:<div className="of-sections">{tabs}
    <label className="of-jump-section" title="All inspector sections"><List size={16}/>
      <select aria-label="All inspector sections" value={value} onChange={e=>pick(e.target.value)}>
        {items.map(k=><option key={k} value={k}>{k}</option>)}
      </select>
    </label></div>;
}
function People({c,people}:{c:Context;people:Employee[]}){
  if(!people.length)return <NoData>No recorded employees in this scope.</NoData>;
  return <>{people.map(a=><button key={a.id+'|'+a.taskId} className="of-item" onClick={()=>c.pick({task:a.taskId,agent:a.id})}>
    <span><strong>{a.name}{a.helper?' · Helper':''}</strong><small>{prettyTeamNames(c.p,a.teamIds)} · {a.operation}</small>
    <small>{a.taskId} · {duration(a.duration)}</small></span><Status value={a.status}/></button>)}</>;
}
function Contributions({c,t}:{c:Context;t:Task}){
  if(!t.contributions.length)return <NoData>No department activities recorded.</NoData>;
  // Same order as the step badges on the map: when the task first reached each department.
  const route=t.contributions.filter(x=>x.id!=='command').sort((a,b)=>(a.started??Infinity)-(b.started??Infinity)||a.id.localeCompare(b.id));
  const hub=t.contributions.filter(x=>x.id==='command');
  return <>{[...route,...hub].map(row=>{
    const d=c.p.departments.find(d=>d.id===row.id);
    const step=route.indexOf(row)+1;
    const names=distinct(c.p.employees.filter(a=>a.taskId===t.id && row.agentIds.includes(a.id)).map(a=>a.name));
    const last=latest(t.events.filter(e=>e.teams.includes(row.id) && e.kind!=='usage'));
    if(!d)return null;
    return <div className="of-contribution" key={row.id}>
      <div className="of-line">{step>0 && <small className="of-step">Step {step}</small>}<TeamTag team={d} onClick={()=>c.pick({task:t.id,team:d.id})}/><div className="of-spacer"/><Status value={row.status}/></div>
      <p>{last?.summary || 'No recorded action'}</p>
      <small>{names.length?names.join(', '):'No agent recorded · department activity only'}</small>
      <small>{row.agentIds.length} agents · {row.activities} operations · {duration(row.duration)} · {count(tokens(row))} tokens{row.allocated?' (est.)':''}</small>
      {row.dependencies.length>0 && <small>Depends on {prettyTeamNames(c.p,row.dependencies)} · {duration(row.delay)}</small>}
    </div>
  })}</>
}
function TaskOverview({c,t}:{c:Context;t:Task}){
  return <>
    <div className="of-line"><Status value={t.status}/><div className="of-spacer"/><Clock3 size={13}/>{duration(t.duration)}</div>
    <div className="of-metrics">
      <Metric title="Teams" value={t.teamIds.length}/><Metric title="Agents" value={t.agentIds.length}/><Metric title="Threads" value={t.threads.length}/>
      <Metric title="Research" value={t.research}/><Metric title="Resources" value={t.resources.length}/><Metric title="Activities" value={t.activities}/>
      <Metric title="Successful" value={t.complete}/><Metric title="Exit warnings" value={t.warnings}/><Metric title="Waiting / blocked" value={t.blocked}/><Metric title="Failed activity" value={t.errors}/>
    </div>
    <Fact label="Source">{t.source}{t.events.some(e=>e.verified)?' · WACLI verified':''}</Fact>
    {t.thread && <Fact label="T3 thread"><ThreadLink e={t}/></Fact>}
    {t.chat && <Fact label={t.chatType==='direct'?'WhatsApp chat':'WhatsApp group'}>{t.chat}</Fact>}
    {t.request && t.request!==t.title && <Fact label="Request">{t.request}</Fact>}
    <Fact label="Project">{t.project}</Fact><Fact label="Priority">{t.priority}</Fact>
    <Fact label="Assigned by">{t.by}</Fact><Fact label="Last owner">{t.owner}</Fact>
    <Fact label="Coordinator">{t.events.some(e=>e.agent==='DnyanAI'||e.by==='DnyanAI')?'DnyanAI':'DnyanAI · office view'}</Fact>
    <Fact label="Progress"><Progress value={t.progress}/></Fact><Fact label="Started">{fullDate(t.started)}</Fact>
    <Fact label="Finished">{fullDate(t.ended)}</Fact>
    {t.parentTask && <button className="of-link" onClick={()=>c.pick({task:t.parentTask})}>Parent task · {t.parentTask}</button>}
    {t.events.some(e=>e.correlation?.startsWith('inferred')) && <p className="of-hint">Includes an inferred thread link. Inspect each event for its basis.</p>}
    {t.events.some(e=>e.threadUnavailable) && <p className="of-hint">The source thread is unavailable. Retained workflow observations are shown.</p>}
    <h4>Team route · in order</h4><Contributions c={c} t={t}/>
    {!!t.suggested.length && <p className="of-hint">Suggested only · {prettyTeamNames(c.p,t.suggested)}. Excluded from participation counts.</p>}
    {t.outcome && <><h4>Recorded outcome</h4><p>{t.outcome}</p></>}
    {!c.demo && t.events.length>0 && <a className="of-link" target="_blank" rel="noopener noreferrer"
      href={'#teams/replay/'+encodeURIComponent(t.id)+'/'+latest(t.events).id+'/'+Number(!!c.helpers)}>
      Open link to task replay at this event ↗</a>}
    <button className="of-replay-btn" onClick={()=>c.startReplay({task:t.id})}><History size={14}/> Replay task</button>
  </>
}
function TeamOverview({c,d,tasks,people,rows}:{c:Context;d:DepartmentRow;tasks:Task[];people:Employee[];rows:Observation[]}){
  const work=tasks.flatMap(t=>t.contributions.filter(x=>x.id===d.id));
  const ids=distinct(people.map(a=>a.id));
  return <>
    <p>{d.responsibilities}</p>{!!d.roles?.length && <small>{d.roles.join(' · ')}</small>}
    <div className="of-metrics"><Metric title="Tasks" value={tasks.length}/><Metric title="Agents" value={ids.length}/><Metric title="Active" value={distinct(people.filter(x=>active(x.status) && x.teamId===d.id).map(x=>x.id)).length}/>
      <Metric title="Completed" value={work.filter(x=>x.status==='completed').length}/>
      <Metric title="Blocked / waiting" value={work.filter(x=>blocked(x.status)).length}/>
      <Metric title="Failed" value={work.filter(x=>x.status==='failed').length}/></div>
    <Fact label="Team lead">{d.lead}</Fact><Fact label="Last activity">{when(latest(rows)?.at)}</Fact>
    <h4>Current work</h4><People c={c} people={people.filter(a=>active(a.status)).slice(0,6)}/>
    <h4>Latest evidence</h4><Events rows={rows.slice(-4)} c={c}/>
    <button className="of-replay-btn" disabled={!rows.length} onClick={()=>c.startReplay({team:d.id,task:c.sel.task})}><History size={14}/> Replay department</button>
  </>
}
function AgentOverview({c,a}:{c:Context;a:Employee}){
  return <><Status value={a.status}/><p>{a.operation}</p>
    <Fact label="Departments">{prettyTeamNames(c.p,a.teamIds)}</Fact>
    <Fact label="Provider">{a.provider}</Fact><Fact label="Model">{a.model}</Fact>
    <Fact label="Last seen">{when(a.last)}</Fact><Fact label="Observed duration">{duration(a.duration)}</Fact>
    <Fact label="Helper">{a.helper?'Yes':'No'}</Fact>
    <ThreadLink e={a}/>{a.parentThread && <Fact label="Parent">{a.parentThread}</Fact>}
    <h4>Usage on this task</h4><Usage row={a}/>
    <button className="of-replay-btn" onClick={()=>c.startReplay({agent:a.id,task:a.taskId})}><History size={14}/> Replay employee</button></>
}
function Detail({c,tab,t,d,a}:{c:Context;tab:string;t?:Task;d?:DepartmentRow;a?:Employee}){
  const {p}=c;
  const inScope=(e:Observation)=>(!t||e.taskId===t.id) && (!d || e.teams.includes(d.id)) && (!a || e.agentId===a.id);
  const rows=p.events.filter(inScope);
  const ops=p.operations.filter(inScope);
  const tasks=p.tasks.filter(x=>(!t||t.id===x.id)&&(!d||x.teamIds.includes(d.id))&&(!a||x.agentIds.includes(a.id)));
  const people=p.employees.filter(x=>(!t||x.taskId===t.id)&&(!d||x.teamIds.includes(d.id))&&(!a||x.id===a.id));
  const edges=p.edges.filter(edge=>(!t||edge.taskId===t.id)&&(!d||edge.from===d.id||edge.to===d.id)&&(!a||edge.fromAgent===a.id || edge.toAgent===a.id ||
    edge.event.agentId===a.id || !!a.thread && edge.event.childThread===a.thread));
  switch(tab){
    case 'Overview':return a?<AgentOverview c={c} a={a}/>:d?<TeamOverview c={c} d={d} tasks={tasks} people={people} rows={rows}/>:t?<TaskOverview c={c} t={t}/>:null;
    case 'Teams':return t?<Contributions c={c} t={t}/>:null;
    case 'Tasks':return <TaskList tasks={tasks} c={c}/>;
    case 'Agents':return <People c={c} people={people}/>;
    case 'Threads':{
      const threads=group(rows.filter(e=>e.thread),e=>e.thread);
      return threads.size?<>{Array.from(threads,([id,events])=>{
        const e=latest(events);
        const children=distinct([...events.map(x=>x.childThread),...p.events.filter(x=>x.parentThread===id && x.taskId===e.taskId).map(x=>x.thread)]);
        return <div className="of-contribution" key={id}>
          <ThreadLink e={e}/><Fact label="Employee">{e.agent}</Fact><Fact label="Provider">{[e.provider,e.model].filter(Boolean).join(' ')||null}</Fact>
          <Fact label="Parent">{e.parentThread}</Fact>
          {children.map(child=><Fact label="Child" key={child}><ThreadLink e={p.events.find(x=>x.thread===child)||{thread:child}}/></Fact>)}
          <small>{events.length} recorded events · {when(e.at)}</small>
        </div>})}</>:<NoData>No retained T3 thread for this selection.</NoData>
    }
    case 'Research':return <><p className="of-hint">Web research and recorded Brain references. Private search terms and memory contents are withheld.</p>
      <Events c={c} rows={ops.filter(e=>e.research || e.memoryCount)} expand/></>;
    case 'Resources':return <><p className="of-hint">Approved tool names, file labels, public domains and command names. Arguments, output and private paths stay hidden.</p>
      <Events c={c} rows={ops.filter(e=>e.resource || e.tool || e.website)} expand/></>;
    case 'Activity timeline':return <><p className="of-hint">Latest first · open an event for its evidence and attribution.</p><Events c={c} rows={rows}/></>;
    case 'Dependencies':{
      const deps=edges.filter(e=>e.kind==='dependency');
      const relevant=new Set(deps.map(edge=>edge.taskId));
      const paths=criticalPaths(p.edges.filter(edge=>relevant.has(edge.taskId)));
      return <>
        <h4>Waits and blockers</h4>
        {paths.map(path=><div key={path.taskId}>
          <button className="of-link" onClick={()=>c.pick({task:path.taskId},'Dependencies')}>{path.taskId}</button>
          {path.cycle.length>0 && <p className="of-warning">Dependency cycle · {prettyTeamNames(p,path.cycle)}</p>}
        {path.path.length>0 && <p className="of-critical-note"><b>Critical path</b> · {[path.path[0].from,...path.path.map(e=>e.to)].map(k=>nameOf(p,k)).join(' → ')} · {duration(path.delay)} summed waits · orange on the map</p>}
        </div>)}
        <ConnectionList c={c} edges={deps}/><h4>Other relationships</h4><ConnectionList c={c} edges={edges.filter(e=>e.kind!=='dependency')}/>
      </>
    }
    case 'Errors and blockers':return <Events c={c} rows={ops.filter(e=>commandWarning(e)||e.status==='failed'||blocked(e.status)||e.error||e.event==='alert')} expand empty="No recorded errors, exit warnings or open blockers."/>;
    case 'Token usage':return <><Usage row={a || (d && t?t.contributions.find(x=>x.id===d.id):d) || t}/><Events c={c} rows={ops.filter(e=>e.kind==='usage')} expand empty="No metering records."/></>;
    case 'Documents':return <Events c={c} rows={ops.filter(e=>e.resourceType?.toLowerCase()==='document'||/\.(md|pdf|docx?|txt)\b/i.test(e.resource || '')||e.memoryKinds?.includes('document'))} expand/>;
    case 'Final resolution':return <>{t && !d && !a && <p>{t.outcome || 'No recorded final outcome.'}</p>}
      <Events rows={ops.filter(e=>e.result || e.kind==='result' || e.status==='completed' && e.kind==='run')} c={c} expand empty="No recorded findings yet."/>
      <p className="of-hint">Completion describes the recorded workflow. It does not certify that an external incident was resolved.</p></>;
    case 'Replay':return <><p>{rows.length} recorded events in this selection.</p>
      <button className="of-replay-btn" disabled={!rows.length} onClick={()=>c.startReplay({task:t?.id||'',team:d?.id||'',agent:a?.id||''})}><History size={14}/> Replay this selection</button>
      <p className="of-hint">The playhead advances one recorded event at a time. The clock shows the actual timestamp.</p></>;
    default:return null;
  }
}
function TaskList({tasks,c}:{tasks:Task[];c:Context}){
  const [limit,setLimit]=useState(32);
  if(!tasks.length)return <NoData>No tasks in this window. Pick a longer time range to inspect history.</NoData>;
  return <>{tasks.slice(0,limit).map(t=><TaskRow c={c} t={t} key={t.id}/>)}{tasks.length>limit && <button onClick={()=>setLimit(limit+40)}>Show more tasks</button>}</>
}
function CommandCenter({c,tab}:{c:Context;tab:string}){
  const {p}=c;
  const alerts=p.operations.filter(e=>commandWarning(e)||e.status==='failed' || blocked(e.status)||e.event==='alert');
  const open=p.tasks.filter(t=>active(t.status));
  const current=open[0]||p.tasks[0];
  const live=distinct(p.employees.filter(a=>a.status==='running').map(a=>a.id));
  const countTasks=(s:string)=>p.tasks.filter(t=>t.status===s).length;
  if(tab==='Activity')return <Events c={c} rows={p.events}/>;
  if(tab==='Connections')return <><p className="of-hint">Team routes are inferred unless the source assigns specific departments. Shared resources do not establish a dependency.</p><ConnectionList c={c} edges={p.edges}/></>;
  if(tab==='Departments')return <>{p.departments.map(d=><button key={d.id} className="of-item" onClick={()=>c.pick({team:d.id})}>
    <span><strong style={{color:d.color}}>{d.short}</strong><small>{d.taskIds.length} tasks · {d.active} active · {d.activities} activities</small></span><ChevronRight size={14}/></button>)}</>;
  if(tab==='Alerts')return <Events c={c} rows={alerts} empty="No recorded errors or blocked operations."/>;
  return <>
    <div className="of-metrics">
      <Metric title="Running agents" value={live.length}/><Metric title="Active teams" value={p.departments.filter(d=>d.running || d.active).length}/>
      <Metric title="Approvals" value={p.operations.filter(e=>e.kind==='approval' && blocked(e.status)).length}/>
      <Metric title="Queued" value={countTasks('queued')}/><Metric title="Completed" value={countTasks('completed')}/>
      <Metric title="Waiting / blocked" value={p.tasks.filter(t=>blocked(t.status)).length}/>
    </div>
    <div className="of-line of-muted"><Radio size={12}/>{open.length} open · {p.employees.filter(a=>a.activity==='investigating').length} investigating
      <div className="of-spacer"/><CircleAlert size={12}/>{p.operations.filter(e=>e.event==='alert' && e.priority==='Critical').length} critical</div>
    {current && <div className="of-current">
      <div className="of-line"><small>{open.length?'Current task':'Last recorded task'}</small><div className="of-spacer"/><Progress value={current.progress}/></div>
      <button onClick={()=>c.pick({task:current.id})}><strong>{current.title}</strong><ArrowUpRight size={16}/></button>
      <small>{[current.project,origin(current)].filter(Boolean).join(' · ')}</small>
    </div>}
    <h4>Task history · {p.tasks.length}</h4><TaskList c={c} tasks={p.tasks}/>
  </>
}
export default function OfficeInspector({c,tab,setTab,close,back}:{c:Context;tab:string;setTab:(v:string)=>void;close:()=>void;back:()=>void}){
  const {p,sel}=c;
  const t=p.tasks.find(t=>t.id===sel.task);
  const d=p.departments.find(d=>d.id===sel.team);
  const a=p.employees.find(a=>a.id===sel.agent && (!t||a.taskId===t.id));
  const edge=p.edges.find(edge=>edge.id===sel.edge);
  const endpoint=(team:string,id?:string)=>team==='command'?'DnyanAI · coordinator':
    p.employees.find(person=>person.taskId===edge.taskId && person.id===id)?.name || 'Department only';
  const home=!t && !a && !d && !edge;
  const tabs=home?homeTabs:a?personTabs:d?teamTabs:taskTabs;
  const section=tabs.includes(tab)?tab:tabs[0];
  const scroll=useRef<HTMLDivElement>(null);
  useEffect(()=>{if(scroll.current)scroll.current.scrollTop=0},[section,sel.task,sel.team,sel.agent,sel.edge]);
  return <aside className="of-inspector" aria-label="Team Office inspector">
    <header>
      {home?<img width="41" height="41" src="/mark.svg" alt=""/>:<button onClick={back} aria-label="Back to previous selection"><ArrowLeft size={15}/></button>}
      <div><small>{home?'DnyanAI':edge?'Connection':a?'Employee':d?'Department':t?.id}</small>
        <strong>{home?'Command Center':edge?nameOf(p,edge.from)+(edge.kind==='shared'?' ↔ ':' → ')+nameOf(p,edge.to):a?.name || d?.name || t?.title}</strong></div>
      <button aria-label="Close inspector" onClick={close}><X size={15}/></button>
    </header>
    {t && (d||a||edge) && <button className="of-crumb" onClick={()=>c.pick({task:t.id})}>{t.id} · {t.title}</button>}
    {!edge && <Tabs items={tabs} value={section} pick={setTab}/>}
    <div className="of-detail" ref={scroll}>
      {edge?<><div className="of-line"><Network size={15}/><strong>{edge.reason}</strong></div>
        <p>{edge.inferred?'Inferred relationship from the event below. This does not establish a recorded assignment.':'Recorded relationship.'}</p>
        <Fact label={nameOf(p,edge.from)}>{endpoint(edge.from,edge.fromAgent)}</Fact>
        <Fact label={nameOf(p,edge.to)}>{endpoint(edge.to,edge.toAgent)}</Fact>
        <p className="of-hint">Lines require both participants on the map. A department with one contributor on this task uses that person as its map endpoint.</p>
        {edge.delay!=null && <Fact label="Observed wait">{duration(edge.delay)}</Fact>}
        <EventCard c={c} e={edge.event} expanded/>
        <h4>Related observations</h4><ConnectionList c={c} edges={p.edges.filter(x=>x.taskId===edge.taskId && x.from===edge.from && x.to===edge.to && x.id!==edge.id)}/></>
        :home?<CommandCenter c={c} tab={section}/>:<Detail c={c} tab={section} t={t} d={d} a={a}/>}
    </div>
    <footer>{c.replay?'Historical view':'Observation only'} · {c.demo?'Simulated data':'Private details withheld'}</footer>
  </aside>
}

