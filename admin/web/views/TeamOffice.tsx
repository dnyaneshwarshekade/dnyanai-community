'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import {
  Activity, Atom, BarChart3, Box, Building2, Camera, ChevronDown, CircleAlert, Crosshair, Expand, Filter,
  Flag, History, Maximize2, Minimize2, Minus, PanelRight, Pause, Play, Plus, RefreshCw, RotateCcw, RotateCw,
  Scan, Search, Settings2, Table2, Users, Workflow, X,
} from 'lucide-react';
import { useAdmin } from '@/components/admin';
import { active, blank, blocked, compareEvents, createOfficeProjector, distinct, matchesTask, noFilters, projectOffice, scene, type Filters, type Observation, type Projection, type Selection } from '@/lib/office';
import { type OfficeAction, type OfficeCamera, type OfficeMapProps, criticalColor, linkColors } from '@/lib/officeMap';
import { page, readableError, feedStatus, ranges, useOfficeFeed, type OfficeWindow } from '@/lib/officeFeed';
import OfficeSearch from '@/components/office/OfficeSearch';
import { initialTable, type Queue, type TableKind } from '@/lib/officeTables';
import { type Context, count, duration, displayStatus, nameOf, when } from '@/components/office/display';
import OfficeInspector from '@/components/office/OfficeInspector';
import Replay from '@/components/office/Replay';
import {type Recording, replaySource, replayFrame} from '@/lib/officeReplay';
import { demoIncident } from '@/lib/officeDemo';
import InspectionActivity from './InspectionActivity';
import './office.css';

const Office2D=dynamic(()=>import('@/components/office/Office2D'),{ssr:false,loading:()=> <div className="of-empty">Preparing the office…</div>});
const Office3D=dynamic(()=>import('@/components/office/Office3D'),{ssr:false,loading:()=> <div className="of-empty">Preparing 3D workstations…</div>});
const OfficeTable=dynamic(()=>import('@/components/office/OfficeTable'),{ssr:false});
const OfficeAnalytics=dynamic(()=>import('@/components/office/OfficeAnalytics'),{ssr:false});

type View='2d'|'3d'|'table'|'analytics';
type Legacy='2d'|'3d'|'flow'|'flow3d';
type Options={paused:boolean;connections:boolean;labels:boolean;quality:OfficeMapProps['quality']};
type Props={ initialView?:View; initialThread?:string; initialWindow?:string; initialHelpers?:boolean; onLayout?:(layout:Legacy,thread:string,window:string,helpers:boolean)=>void };
type Memory={range:OfficeWindow;selection:Selection;filters:Filters;view:View;options:Options;table:TableKind;tab:string};
const cameras:Record<OfficeCamera,string>={overview:'Entire office',isometric:'Isometric',orbit:'Free orbit',department:'Department focus',employee:'Follow employee',task:'Follow task',first:'Walkthrough',top:'Top down',tour:'Guided tour',locked:'Locked view'};
const viewItems=[['2d','2D',null],['3d','3D',Box],['table','Table',Table2],['analytics','Analytics',BarChart3]] as const;
const defaultSettings:Options={paused:false,labels:true,connections:true,quality:'Adaptive'};
const pref='dnyanadmin-office';
const remember=(settings:Memory)=>{try{sessionStorage.setItem(pref,JSON.stringify(settings))}catch{}};
function previous():Partial<Memory>{
  try{
    const x=JSON.parse(sessionStorage.getItem(pref) || '{}');
    if(!x.range || !x.selection || !x.options || !x.filters || !viewItems.some(v=>v[0]===x.view))return {};
    return x;
  }catch{return {}}
}
const asInput=(ms:number)=>new Date(ms-new Date(ms).getTimezoneOffset()*60000).toISOString().slice(0,16);
function FilterPresets({filters,apply}:{filters:Filters;apply:(v:Filters)=>void}){
  const storage=pref+'-presets';
  const [items,setItems]=useState<Array<{name:string;filters:Filters}>>(()=>{
    try{const list=JSON.parse(localStorage.getItem(storage)||'[]');return Array.isArray(list)?list:[]}catch{return []}
  });
  const [name,setName]=useState('');
  const [message,setMessage]=useState('');
  function save(next:typeof items){
    try{localStorage.setItem(storage,JSON.stringify(next));setItems(next);setMessage('');setName('')}
    catch{setMessage('Unable to save filters in this browser.')}
  }
  return <details className="of-intervals"><summary>Saved filters · this browser</summary>
    <div className="of-line"><input aria-label="Filter name" maxLength={40} placeholder="Filter name" value={name} onChange={e=>setName(e.target.value)}/>
      <button disabled={!name.trim() || items.some(x=>x.name===name.trim())} onClick={()=>save([...items,{name:name.trim(),filters}])}>Save</button></div>
    {items.map(item=><div className="of-line" key={item.name}>
      <button onClick={()=>apply({...noFilters,...item.filters})}>{item.name}</button>
      <button aria-label={'Remove '+item.name} onClick={()=>save(items.filter(x=>x!==item))}>Remove</button></div>)}
    <small>{message||'Time range and helper visibility stay unchanged.'}</small>
  </details>
}
function FrameCheck({paused}:{paused:boolean}){
  const [result,report]=useState('');
  const [testing,run]=useState(false);
  const button=useRef<HTMLButtonElement>(null);
  useEffect(()=>{
    if(!testing)return;
    const canvas=button.current?.closest('.office')?.querySelector<HTMLCanvasElement>('canvas[data-frame]');
    if(paused||!canvas){report('Resume animations and wait for the map to load.');run(false);return}
    const first=Number(canvas.dataset.frame), start=performance.now();
    const stop=()=>{report('Check interrupted. Keep this tab visible.');run(false)};
    const timer=setTimeout(()=>{
      const elapsed=performance.now()-start;
      const frames=Number(canvas.dataset.frame)-first;
      if(!canvas.isConnected||frames<0){stop();return}
      report(frames? (frames*1000/elapsed).toFixed(1)+' fps · '+canvas.width+' × '+canvas.height+' pixels':'No frames recorded. Check animation settings.');
      run(false);
    },5000);
    document.addEventListener('visibilitychange',stop);
    return ()=>{clearTimeout(timer);document.removeEventListener('visibilitychange',stop)};
  },[testing,paused]);
  return <div className="of-field">
    <button ref={button} disabled={testing||paused} onClick={()=>run(true)}>Measure frame rate</button>
    <small role="status">{testing?'Measuring for 5 seconds…':result||'On this device'}</small>
  </div>
}
function OptionsPanel({o,patch,range,change,p,filters,filter,locked,advanced}:{o:Options;patch:(v:Partial<Options>)=>void;range:OfficeWindow;change:(v:OfficeWindow)=>void;p:Projection;filters:Filters;filter:(v:Filters)=>void;locked:boolean;advanced:boolean}){
  if(advanced)return <>
    <h4>Map settings</h4>
    {([['labels','Department labels'],['connections','Connections'],['paused','Pause animations']] as const).map(([k,label])=>
      <label className="of-field" key={k}>{label}<input type="checkbox" checked={o[k]} onChange={e=>patch({[k]:e.target.checked})}/></label>)}
    <label className="of-field">Graphics quality<select value={o.quality} onChange={e=>patch({quality:e.target.value as Options['quality']})}>
      {['Adaptive','Low','High'].map(s=><option key={s}>{s}</option>)}</select></label>
    <p className="of-hint">Drag to move the view. Use the wheel to zoom. Open the directory for keyboard selection.</p>
    <FrameCheck paused={o.paused}/>
    <h4>Connection key</h4>
    <div className="of-key">{Object.entries(linkColors).map(([k,color])=><span key={k}><i style={{background:color}}/>{k}</span>)}<span><i style={{background:criticalColor}}/>critical path</span></div>
    <p className="of-hint">Routes inferred from work are labelled in the inspector. A shared resource does not prove a handoff.</p>
  </>;
  return <><h4>Filters</h4>
    <label className="of-field">Include helper runs<input type="checkbox" disabled={locked} checked={range.helpers} onChange={e=>change({...range,helpers:e.target.checked})}/></label>
    {([['active','Active teams only'],['blocked','Waiting or blocked only'],['hideIdle','Hide idle employees']] as const).map(([k,label])=>
      <label className="of-field" key={k}>{label}<input type="checkbox" checked={filters[k]} onChange={e=>filter({...filters,[k]:e.target.checked})}/></label>)}
    <small>Hide idle applies to map employees and the Agents table, including exports.</small>
    {locked && <small>The replay follows the tasks selected when it began. Exit replay to change its scope.</small>}
    {!locked && (['project','source','status','team'] as const).map(k=><label key={k} className="of-field">{k[0].toUpperCase()+k.slice(1)}
      <select value={filters[k]} onChange={e=>filter({...filters,[k]:e.target.value})}><option value="">All</option>
      {(k==='team'?p.departments.map(d=>d.id):distinct(p.tasks.map(t=>t[k]))).map(s=><option key={s} value={s}>{k==='team'?nameOf(p,s):k==='status'?displayStatus(s):s}</option>)}
    </select></label>)}
    {!locked && <><button onClick={()=>filter(noFilters)}>Clear filters</button>
      <FilterPresets filters={filters} apply={filter}/></>}
  </>
}
function CustomRange({range,apply}:{range:OfficeWindow;apply:(start:number,end:number)=>void}){
  const [start,from]=useState(()=>asInput(range.start??Date.now()-86400000)),[end,to]=useState(()=>asInput(range.end??Date.now()));
  const a=Date.parse(start),b=Date.parse(end);
  return <form className="of-pop" onSubmit={e=>{e.preventDefault();apply(a,b)}}>
    <h4>Custom time range</h4>
    <small>Local time · {Intl.DateTimeFormat().resolvedOptions().timeZone}</small>
    <label>Start<input type="datetime-local" required value={start} onChange={e=>from(e.target.value)}/></label>
    <label>End<input type="datetime-local" required value={end} onChange={e=>to(e.target.value)}/></label>
    {a>b && <p role="alert">Start must precede the end.</p>}
    {b>Date.now() && <p role="alert">End must be in the past.</p>}
    <button className="of-primary" disabled={!a||!b||a>b||b>Date.now()}>Apply range</button>
  </form>
}
const sampleHash=()=>typeof location!=='undefined' && location.hash.slice(1).split('/')[1]==='demo';
const setSample=(on:boolean)=>{location.hash=on?'teams/demo':'teams'};
function DataHealth({payload,now}:{now:number;payload:ReturnType<typeof useOfficeFeed>['payload']}){
  if(payload?.demo)return <><h4>Sample incident</h4>
    <p className="of-hint">Invented data built in your browser. Nothing is fetched, stored, sent or started. Live updates are off while it is shown.</p>
    <button onClick={()=>setSample(false)}>Return to live activity</button></>;
  return <><h4>Source status</h4>
    {Object.entries(payload?.sources||{}).map(([k,v])=>{
      const at=payload?.sourceSuccess?.[k] || (v==='ready'?payload?.syncedAt:null);
      return <div className="of-field" key={k}><span>{k.toUpperCase()}<br/><small>{at?'Last OK '+when(at)+' · '+duration(Math.max(0,now-at))+' ago':'No successful check this session'}</small></span><strong>{v}</strong></div>
    })}
    <p className="of-hint">Last check · {when(payload?.syncedAt)}<br/>Retention · {payload?.retentionDays?payload.retentionDays+' days':'No time limit'}</p>
    <p className="of-hint">No agents, tools or messages are started from this page. Times are local. A dash means no measurement is available.</p>
    <button onClick={()=>setSample(true)}>Show sample incident</button></>
}

export default function TeamOffice({initialView,initialThread,initialWindow,initialHelpers,onLayout}:Props){
  const {auto}=useAdmin();
  const [saved]=useState(previous);
  const [range,change]=useState<OfficeWindow>(()=>({...saved.range,window:initialWindow||saved.range?.window||'live',helpers:initialHelpers??saved.range?.helpers??false}));
  const [filters,filter]=useState<Filters>({...noFilters,...saved.filters});
  const [settings,options]=useState<Options>(()=>({...defaultSettings,...saved.options,paused:typeof window!=='undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches || !!saved.options?.paused}));
  const [view,switchView]=useState<View>(initialView||saved.view||'2d');
  const [selection,select]=useState<Selection>(saved.selection||blank);
  const [tab,chooseTab]=useState(saved.tab||'Tasks');
  const [table,changeTable]=useState<TableKind>(saved.table||'tasks');
  const [tableState,setTableState]=useState(initialTable);
  const position=useRef({top:0,left:0,focus:false});
  const [camera,setCamera]=useState<OfficeCamera>('overview');
  const [r,recording]=useState<Recording|null>(null);
  const [panel,setPanel]=useState('');
  const [moreTools,setMoreTools]=useState(false);
  const [open,show]=useState(()=>typeof window==='undefined'||window.innerWidth>=1100);
  const [notice,tell]=useState('');
  const [full,setFull]=useState(false);
  const [paused,hold]=useState(false);
  const [sample,showSample]=useState(sampleHash);
  // A selected task with no activity in the current window stays in focus from its own record.
  const [pinned,pin]=useState<{task:string;events:Observation[]}|null>(null);
  const live=auto&&!paused&&!r&&!sample;
  const feed=useOfficeFeed(range,live,sample);
  // The sample is fixed at the moment it opens, so its clock does not move.
  const demoPage=useMemo(()=>sample?demoIncident(Date.now()):undefined,[sample]);
  const payload=demoPage||feed.payload, error=sample?'':feed.error, reload=feed.reload;
  const host=useRef<HTMLDivElement>(null);
  const actionRef=useRef<OfficeMapProps['actionRef']['current']>(null);
  const previousTask=useRef<Selection[]>([]);
  const pending=useRef(initialThread);
  const last=useRef(new Map<string,string>());

  const snapshot=()=>({view,tab,open,table,tableState,filters,position:{...position.current},selection:sel,camera});
  const previousView=useRef<ReturnType<typeof snapshot>>();
  const [linkedHelpers,setLinkedHelpers]=useState<boolean>();
  const menu=useRef<HTMLDivElement>(null);
  const patch=(v:Partial<Options>)=>options(o=>({...o,...v}));
  const toggle=(v:string)=>setPanel(k=>k===v?'':v);
  const seek=useCallback((index:number)=>recording(old=>old && {...old,index}),[]);
  const catalog=r?.departments||payload?.departments;
  const clock=r?r.events[r.index].at:payload?.windowEnd||0;
  const events=useMemo(()=>{
    if(r)return replayFrame(r);
    const base=payload?.events||[];
    if(!pinned || pinned.task!==selection.task || sample)return base;
    const seen=new Set(base.map(e=>e.id));
    const extra=pinned.events.filter(e=>!seen.has(e.id));
    return extra.length?[...base,...extra].sort(compareEvents):base;
  },[r,payload?.events,pinned,selection.task,sample]);
  const project=useMemo(()=>createOfficeProjector(),[]);
  const raw=useMemo(()=>project(events,catalog||[],clock),[events,catalog,clock,project]);
  const p=useMemo(()=>{
    if(r || !Object.values(filters).some(Boolean))return raw;
    const ids=new Set(raw.tasks.filter(t=>matchesTask(t,filters)).map(t=>t.id));
    if(ids.size===raw.tasks.length)return raw;
    return projectOffice(events.filter(e=>ids.has(e.taskId)),catalog||[],clock);
  },[raw,filters,events,catalog,clock,r]);
  // A replay cursor cannot reveal an identity from a later event, even via a saved selection.
  const sel:Selection={
    task:p.tasks.some(t=>t.id===selection.task)?selection.task:'',
    agent:p.employees.some(a=>a.id===selection.agent && (!selection.task||selection.task===a.taskId))?selection.agent:'',
    team:p.departments.some(d=>d.id===selection.team)?selection.team:'',
    edge:p.edges.some(e=>e.id===selection.edge)?selection.edge:'',
    seat:selection.agent?selection.seat:undefined,
  };
  const rendered=useMemo(()=>scene(p,sel,filters),[p,sel.task,sel.team,sel.agent,sel.edge,sel.seat,filters]);
  const isMap=view==='2d'||view==='3d';
  const pick=(change:Partial<Selection>,next?:string)=>{
    if(Object.values(sel).some(Boolean))previousTask.current=[...previousTask.current.slice(-8),sel];
    const target={...blank,...change};
    select(target);chooseTab(next||(Object.values(target).some(Boolean)?'Overview':'Tasks'));show(true);setPanel('');
    if(target.team && camera==='employee')setCamera('department');
    if(target.agent && camera==='department')setCamera('employee');
  };
  const startReplay=(scope:Partial<Selection>={task:sel.task,agent:sel.agent,team:sel.team})=>{
    const allowed=new Set(p.tasks.map(t=>t.id));
    const source=r?r.history.filter(e=>!scope.task || e.taskId===scope.task):events.filter(e=>allowed.has(e.taskId));
    const recorded=replaySource(source,catalog||[],{...blank,...scope},!!payload?.demo);
    if(!recorded.events.length){tell('No recorded events in this selection.');return}
    if(!r){
      previousView.current=snapshot();
      setTableState(initialTable);position.current={top:0,left:0,focus:false};
    }
    if(window.innerWidth<1100)show(false);recording(recorded);select(recorded.scope);chooseTab('Overview');setPanel('');tell('');
    previousTask.current=[];
    if(!isMap)switchView('2d');
  };
  const exit=()=>{
    recording(null);previousTask.current=[];
    const before=previousView.current;
    if(before){
      switchView(before.view);chooseTab(before.tab);show(before.open);select(before.selection);
      changeTable(before.table);filter(before.filters);setCamera(before.camera);setTableState(before.tableState);
      position.current={...before.position,focus:before.view==='table'};
    }else{select(blank);chooseTab('Tasks')}
    previousView.current=undefined;tell('');setPanel('');
    if(linkedHelpers!=null){setLinkedHelpers(undefined);history.replaceState(null,'','#teams')}
  };
  const currentView=useRef(snapshot);
  currentView.current=snapshot;
  useEffect(()=>{
    let controller:AbortController|undefined;
    function follow(){
      controller?.abort();
      const match=/^#teams\/replay\/(TASK-[0-9]{4}-[A-F0-9]{12})\/([0-9]+)\/([01])$/.exec(location.hash);
      if(!match)return;
      const [,task,event,flag]=match;
      const request=new AbortController();
      controller=request;
      const helpers=flag==='1';
      tell('Loading linked replay…');
      page({window:'all',helpers},undefined,request.signal,tell,task).then(data=>{
        if(!data||request.signal.aborted)return;
        const at=data.events.find(e=>e.id===Number(event));
        if(!at){tell('This replay event is no longer available.');return}
        const linked=replaySource(data.events,data.departments,{...blank,task:at.taskId},false);
        linked.index=linked.events.findIndex(e=>e.id===at.id);
        previousView.current??=currentView.current();
        setTableState(initialTable);position.current={top:0,left:0,focus:false};
        setLinkedHelpers(helpers);recording(linked);select(linked.scope);switchView('2d');
        chooseTab('Overview');show(window.innerWidth>=1100);tell('');
      }).catch(err=>{if(!request.signal.aborted)tell(readableError(err))});
    }
    follow();window.addEventListener('hashchange',follow);
    return ()=>{controller?.abort();window.removeEventListener('hashchange',follow)};
  },[]);
  const c:Context={p,sel,pick,replay:!!r,demo:!!payload?.demo,helpers:linkedHelpers??range.helpers,historical:range.window==='custom',reload,startReplay};
  const handle=(action:OfficeAction)=>{
    if(!actionRef.current)return;
    try{actionRef.current(action)}catch{tell('Unable to change the view. Try resetting the camera.')}
  };
  const changeLayout=(flow:boolean)=>{
    const legacy=flow?(view==='3d'?'flow3d':'flow'):(view==='3d'?'3d':'2d');
    const thread=p.employees.find(a=>a.id===sel.agent && (!sel.task||a.taskId===sel.task))?.thread || '';
    if(onLayout)onLayout(legacy,thread,range.window,range.helpers);
    else {try{localStorage.setItem('dnyanadmin-map',legacy)}catch{}location.hash='agents'}
  };
  const changeMode=(v:View)=>{if(v!=='3d')setCamera('overview');switchView(v);setPanel('');if(window.innerWidth<1100)show(false);else if(!sel.task && !sel.agent && !sel.team)show((v==='2d'||v==='3d')&&window.innerWidth>=1100)};
  const investigate=(kind:TableKind,search='',queue:Queue='')=>{
    position.current={top:0,left:0,focus:false};
    setTableState({...initialTable,search,queue});
    changeTable(kind);changeMode('table');select(blank);show(false);
  };
  const fallback=useCallback((reason:string)=>{setCamera('overview');switchView('2d');tell(reason)},[]);
  useEffect(()=>{
    const sync=()=>{const on=sampleHash();showSample(old=>{if(old!==on){recording(null);select(blank);setPanel('')}return on})};
    window.addEventListener('hashchange',sync);return ()=>window.removeEventListener('hashchange',sync);
  },[]);
  useEffect(()=>{
    if(!r && !sample)remember({range,selection,filters,view,options:settings,table,tab});
  },[range,selection,filters,view,settings,table,tab,r,sample]);
  useEffect(()=>{
    if(!pending.current||!payload||r)return;
    const a=raw.employees.find(a=>a.thread===pending.current || a.id===pending.current);
    if(a){
      if(!p.employees.some(e=>e.id===a.id && e.taskId===a.taskId))filter(noFilters);
      if(selection.agent!==a.id || !raw.employees.some(e=>e.id===a.id && e.taskId===selection.task))pick({agent:a.id,task:a.taskId});
      pending.current=undefined
    }
  },[raw,payload,r]);
  useEffect(()=>{
    if(r || !payload || !live)return;
    const complete=p.tasks.find(t=>t.status==='completed' && ['queued','running','waiting','blocked'].includes(last.current.get(t.id)));
    if(complete)tell('Completed · '+complete.title);
    last.current=new Map(p.tasks.map(t=>[t.id,t.status]));
  },[p,r,live,payload]);
  const inWindow=!!selection.task && (payload?.events||[]).some(e=>e.taskId===selection.task);
  useEffect(()=>{
    const task=selection.task;
    if(r || sample || !payload || payload.demo || !task || (inWindow && pinned?.task!==task))return;
    // While live, refresh the pinned record when the feed moves so its focus keeps up.
    const request=new AbortController();
    page({window:'all',helpers:range.helpers},undefined,request.signal,()=>{},task).then(data=>{
      if(!data || request.signal.aborted)return;
      const own=data.events.filter(e=>e.taskId===task);
      pin(own.length?{task,events:own}:null);
      if(!own.length)tell('This task has no recorded activity.');
    }).catch(err=>{if(!request.signal.aborted)tell(readableError(err))});
    return ()=>request.abort();
  },[selection.task,inWindow,live?payload?.revision:0,r,sample,!!payload,range.helpers]);
  useEffect(()=>{if(pinned && pinned.task!==selection.task)pin(null)},[selection.task,pinned]);
  useEffect(()=>{
    const changed=()=>setFull(document.fullscreenElement===host.current);
    const outside=(ev:PointerEvent)=>{if(!menu.current?.contains(ev.target as Node))setPanel('')};
    const key=(ev:KeyboardEvent)=>{if(ev.key==='Escape'){if(!panel && window.matchMedia('(max-width:1099px),(max-height:619px)').matches)show(false);setPanel('');if(!document.fullscreenElement)setFull(false)}};
    document.addEventListener('fullscreenchange',changed);document.addEventListener('pointerdown',outside);document.addEventListener('keydown',key);
    return ()=>{document.removeEventListener('fullscreenchange',changed);document.removeEventListener('pointerdown',outside);document.removeEventListener('keydown',key)};
  },[panel]);
  const fullscreen=()=>{
    if(full){if(document.fullscreenElement)document.exitFullscreen().catch(()=>setFull(false));else setFull(false)}
    else if(host.current?.requestFullscreen)host.current.requestFullscreen().catch(()=>setFull(true));else setFull(true)
  };
  const followLive=()=>{
    const task=sel.task||selection.task;
    if(r)exit();if(sample)setSample(false);hold(false);change({window:'live',helpers:range.helpers});reload();
    if(!task)return;
    // Keep the task in focus and frame every department it worked in.
    if(r)select({...blank,task});
    if(view==='3d')setCamera('task');else setTimeout(()=>handle('team'),300);
  };
  const mapProps:OfficeMapProps={...rendered,...settings,clock,actionRef,camera,replay:!!r,demo:c.demo,
    selectedAgent:sel.agent,selectedTeam:sel.team,selectedTask:sel.task,selectedEdge:sel.edge,onCamera:setCamera,
    onTeam:id=>pick(id?{team:id,task:p.tasks.find(t=>t.id===sel.task)?.teamIds.includes(id)?sel.task:''}:{}),
    onAgent:id=>{
      const person=rendered.agents.find(a=>a.id===id);
      pick(person?{agent:person.person||id,task:person.taskId,seat:person.teamId}:{});
    },
    onEdge:id=>pick(id?{edge:id,task:p.edges.find(e=>e.id===id)?.taskId||''}:{}),onFallback:fallback};
  useEffect(()=>{
    if(!open || !payload || !host.current)return;
    const root=host.current;
    const main=root.querySelector<HTMLElement>('.of-main');
    const sheet=root.querySelector<HTMLElement>('.of-inspector');
    if(!main || !sheet)return;
    const media=window.matchMedia('(max-width:1099px),(max-height:619px)');
    let trigger:HTMLElement|null=null;
    const sync=()=>{
      if(media.matches){
        trigger=document.activeElement as HTMLElement;
        main.inert=true;
        sheet.querySelector<HTMLButtonElement>('[aria-label="Close inspector"]')?.focus();
      }else main.inert=false;
    };
    sync();media.addEventListener('change',sync);
    return ()=>{
      media.removeEventListener('change',sync);
      main.inert=false;
      if(trigger?.isConnected && media.matches)trigger.focus({preventScroll:true});
    };
  },[open,!!payload]);
  const statuses=p.departments.filter(d=>d.active||d.running).length;
  const waiting=p.tasks.filter(t=>blocked(t.status)).length;
  const running=distinct(p.employees.filter(a=>active(a.status)).map(a=>a.id)).length;
  const filterCount=Object.values(filters).filter(Boolean).length+Number(range.helpers);
  const headline=sel.task|| (sel.team?nameOf(p,sel.team):'');
  const [now,setNow]=useState(Date.now);
  useEffect(()=>{
    if(panel!=='sources' && (!live || range.window==='custom'))return;
    const timer=setInterval(()=>setNow(Date.now()),3000);
    return ()=>clearInterval(timer);
  },[live,range.window,panel]);
  const focused=p.tasks.find(t=>t.id===sel.task);
  const focusNote=focused?(pinned?.task===focused.id && !inWindow?'Task in focus · no activity in this window, showing its last recorded state':
    'Task in focus · '+(live && active(focused.status)?'live · ':'')+'steps number the departments in the order it reached them'):'';
  const health=feedStatus(payload,error,live,!!r,range.window==='custom',now);
  const warnings=payload?.warnings?.join(' ')|| (health==='Stale'?'Activity is out of date.':'');
  const stale=health==='Stale'||health==='Unavailable';
  const lastSync=stale && payload?' · Last successful sync '+when(payload.syncedAt):'';
  return <div className={'office'+(full?' of-full':'')} ref={host} data-view={view} data-replay={!!r}>
    <div className="of-toolbar" ref={menu}>
      <div className="of-tools of-primary-row">
        <div className="of-switch of-layout" role="group" aria-label="Layout">
          <button onClick={()=>changeLayout(false)}><Atom size={15}/>Quantum</button>
          <button onClick={()=>changeLayout(true)}><Workflow size={15}/>Flow</button>
          <button aria-pressed="true" onClick={()=>changeMode('2d')}><Building2 size={15}/>Teams</button>
        </div>
        <div className="of-switch" role="group" aria-label="View">{viewItems.map(([id,label,Icon])=>
          <button key={id} aria-pressed={view===id} onClick={()=>changeMode(id)}>{Icon && <Icon size={14}/>}{label}</button>)}</div>
        <OfficeSearch p={p} pick={pick} hideIdle={filters.hideIdle} results={investigate}
          scope={r?'Replay':sample?'Simulation':ranges.find(([key])=>key===range.window)?.[1]||range.window}
          clear={!r&&Object.values(filters).some(Boolean)?()=>filter(noFilters):undefined}
          history={r||sample||range.window==='all'?undefined:()=>change({window:'all',helpers:range.helpers})}/>
        <div className="of-spacer"/>
        {c.demo && <button className="of-simulated" title="Sample incident · invented data · select to return to live activity" onClick={()=>setSample(false)}>SIMULATED<X className="of-simulated-x" size={11}/></button>}
        <button title="Source status" className="of-health" data-health={health} aria-label="Source status" onClick={()=>toggle('sources')}><i data-state={stale||warnings||health==='Degraded'?'error':r?'replay':live?'live':'hold'}/><span className="of-health-text">{health}</span></button>
        <button className="of-fullscreen" title="Fullscreen" aria-label={full?'Exit fullscreen':'Fullscreen'} onClick={fullscreen}>{full?<Minimize2 size={15}/>:<Maximize2 size={15}/>}</button>
      </div>
      <div className={'of-tools of-second-row'+(moreTools?' of-expanded':'')}>
        <button className="of-mobile-menu" aria-expanded={moreTools} onClick={()=>setMoreTools(!moreTools)}>{moreTools?'Less':'More'}</button>
        <select aria-label="Time range" disabled={!!r||c.demo} value={range.window} onChange={e=>{const w=e.target.value;if(w==='custom')toggle('dates');else change({window:w,helpers:range.helpers})}}>
          {ranges.map(([k,l])=><option key={k} value={k}>{l}</option>)}</select>
        {range.window==='custom' && <button disabled={!!r} onClick={()=>toggle('dates')}>Dates</button>}
        <button onClick={followLive} className="of-secondary" aria-pressed={range.window==='live' && live}
          title={sel.task?'Follow the selected task live: its departments, people and connections':'Latest 15 minutes including active work'}><RadioIcon/> Live</button>
        <button className="of-secondary" aria-pressed={!!r} disabled={!r && !events.length} onClick={()=>r?exit():startReplay()} title="Replay selected work"><History size={14}/>{r?'Exit replay':'Replay'}</button>
        {!r && !c.demo && !sample && <button className="of-secondary" aria-expanded={panel==='inspections'} onClick={()=>toggle('inspections')}><Workflow size={14}/> Inspections</button>}
        <button aria-expanded={panel==='filters'} aria-pressed={!!filterCount} onClick={()=>toggle('filters')}><Filter size={14}/> Filters{filterCount?' · '+filterCount:''}</button>
        {isMap && <>
          <button onClick={()=>handle('fit')} className="of-secondary" title="Fit entire office"><Scan size={15}/> Fit</button>
          <button className="of-icon of-secondary" aria-label="Fit selection" title="Fit selection" disabled={!sel.team&&!sel.task&&!sel.agent} onClick={()=>handle('team')}><Crosshair size={15}/></button>
          {view==='3d' && <select className="of-secondary" aria-label="Office camera" value={camera} onChange={ev=>setCamera(ev.target.value as OfficeCamera)}>
            {Object.entries(cameras).map(([key,label])=><option key={key} value={key} disabled={(key==='department'&&!sel.team)||(key==='employee'&&!sel.agent)||(key==='task'&&!sel.task)}>{label}</option>)}</select>}
          <button className="of-secondary" aria-label={settings.paused?'Resume animations':'Pause animations'} title={settings.paused?'Resume animations':'Pause animations'} onClick={()=>patch({paused:!settings.paused})}>{settings.paused?<Play size={14}/>:<Pause size={14}/>}</button>
          <button className="of-secondary" aria-label="Map settings" title="Map settings" aria-expanded={panel==='settings'} onClick={()=>toggle('settings')}><Settings2 size={15}/></button>
        </>}
        <div className="of-spacer"/>
        {!r && <button className="of-secondary" aria-label="Refresh activity" title="Refresh activity" onClick={reload}><RefreshCw size={14}/></button>}
        <button className="of-inspect-toggle" title="Toggle inspector" aria-label="Toggle inspector" aria-pressed={open} onClick={()=>show(!open)}><PanelRight size={15}/><span>Inspector</span></button>
        {onLayout && <a className="of-secondary" href="#teams" title="Open Team Office"><Expand size={13}/> Team Office</a>}
      </div>
      {(panel==='settings'||panel==='filters')&&<div className="of-pop of-settings"><OptionsPanel {...{o:settings,patch,range,change,p:raw,filters,filter,locked:!!r,advanced:panel==='settings'}}/></div>}
      {panel==='inspections' && !r && !c.demo && !sample && <InspectionActivity/>}
      {panel==='sources' && <div className="of-pop of-sources"><DataHealth payload={payload} now={now}/>{!r && !c.demo && <button onClick={()=>hold(!paused)}>{paused?'Resume':'Pause'} live updates</button>}</div>}
      {panel==='dates' && <CustomRange range={range} apply={(start,end)=>{change({window:'custom',helpers:range.helpers,start,end});setPanel('')}}/>}
    </div>
    {(notice || error || warnings) && <div className="of-warning" role="status"><CircleAlert size={14}/>{error||warnings||notice}{lastSync}
      {error||stale?<button onClick={reload}>Retry</button>:warnings?<button onClick={()=>toggle('sources')}>Sources</button>:<button aria-label="Dismiss" onClick={()=>tell('')}><X size={12}/></button>}</div>}
    {feed.progress && !sample && <div className="of-warning" role="status">{feed.progress}</div>}
    <div className={'of-workspace'+(open?' of-open':'')}>
      <div className="of-main">
        <div className="of-summary">
          <span><b>{p.tasks.length}</b> {p.tasks.length===1?"task":"tasks"}</span><span><b>{statuses}</b> active {statuses===1?"team":"teams"}</span>
          <span><b>{running}</b> active {running===1?"agent":"agents"}</span><span className={waiting?'of-amber':''}><b>{waiting}</b> waiting / blocked</span>
          <div className="of-spacer"/>
          {headline && <button className="of-clear" onClick={()=>{select(blank);chooseTab('Tasks');previousTask.current=[]}} title="Clear selection">{headline}<X size={12}/></button>}
          <small>{when(clock,true)}</small>
        </div>
        <div className="of-stage">
          {!payload && !r?<div className="of-empty">{error?'Activity unavailable.':'Loading activity…'}</div>:
            view==='2d'?<Office2D {...mapProps}/>:view==='3d'?<Office3D {...mapProps}/>:view==='table'?<OfficeTable key={r?'replay':'current'} c={c} hideIdle={filters.hideIdle} kind={table} change={changeTable}
              state={tableState} patch={v=>setTableState(old=>({...old,...v}))} position={position}/>:
              <OfficeAnalytics c={c} investigate={queue=>investigate('tasks','',queue)} lower={r?events[0]?.at:payload.windowStart}/>}
          {isMap && payload && <div className="of-zoom">
            {([['in','Zoom in',Plus],['out','Zoom out',Minus],['rotate','Rotate',RotateCw],['reset','Reset camera',RotateCcw],['png','Save PNG',Camera]] as const).map(([k,label,Icon])=>
              <button key={k} title={label} aria-label={label} onClick={()=>handle(k)} disabled={camera==='locked'&&view==='3d'&&k!=='png'&&k!=='reset'}><Icon size={15}/></button>)}
          </div>}
        </div>
        {r && <Replay key={JSON.stringify(r.scope)} r={r} p={p} seek={seek} exit={exit}/>}
        {isMap && !r && <div className="of-caption"><span><i/> Recorded activity · department links may be inferred</span><span>{c.demo?'Simulation · no live work':focusNote||(p.tasks.length?'Select a desk or route to inspect':'No tasks in this window')}</span></div>}
      </div>
      {open && (payload||r) && <OfficeInspector c={c} tab={tab} setTab={chooseTab} close={()=>show(false)} back={()=>{
        const target=previousTask.current.pop()||blank;select(target);chooseTab(Object.values(target).some(Boolean)?'Overview':'Tasks');
      }}/>}
    </div>
  </div>
}
function RadioIcon(){return <Activity size={14}/>}

