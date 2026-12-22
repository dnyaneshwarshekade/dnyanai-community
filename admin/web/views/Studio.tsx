'use client';

import { useEffect, useRef, useState } from 'react';
import { Activity, Bell, CalendarClock, MessageCircle, Bot, BrainCircuit, CheckCheck, GitBranch, Grip, Play, Plus, Save, ScrollText, Server, Trash2, Zap } from 'lucide-react';
import { api } from '@/lib/api';
import { useAdmin } from '@/components/admin';
import './studio.css';

const kinds = {
  trigger: { name: 'Start', icon: Zap, fields: {} },
  n8n: { name: 'n8n workflow', icon: GitBranch, fields: {} },
  services: { name: 'Service health', icon: Server, fields: {} },
  schedules: { name: 'Scheduled work', icon: CalendarClock, fields: {} },
  whatsapp: { name: 'WhatsApp delivery (24h)', icon: MessageCircle, fields: {} },
  alerts: { name: 'Health alerts', icon: Bell, fields: {} },
  agents: { name: 'Agent activity', icon: Activity, fields: {} },
  condition: { name: 'Condition', icon: GitBranch, fields: { field: 'Input or upstream field', equals: 'Equals' } },
  approval: { name: 'Approval', icon: CheckCheck, fields: {} },
  brain: { name: 'Brain recall', icon: BrainCircuit, fields: { project: 'Project', query: 'Query' } },
  ai: { name: 'AI analysis', icon: Bot, fields: { role: 'Role', prompt: 'Prompt' } },
  output: { name: 'Local report', icon: ScrollText, fields: { message: 'Message' } },
};
type Catalog = {pilot?:{verified:number;total:number;lastAt:number};state:'disabled'|'offline'|'ready';checkedAt:number;workflows:{alias:string;revision:string;label:string;inputs:string[]}[]};
type Kind = keyof typeof kinds;
type Step = { id: string; label: string; kind: Kind; x: number; y: number; config: Record<string, string|number> };
type Edge = { source: string; target: string; when?: 'true'|'false' };
type Graph = { id: string; name: string; nodes: Step[]; edges: Edge[] };
type Workflow = { id: string; name: string; graph: Graph; version: number; versions: number[] };
type Run = { id:string; workflowId:string; requestId:string; simulate:boolean; status:string; version:number;
  graph:Graph; events:{node:string;status:string;at:number|string;output?:unknown}[] };
type Snapshot = { templates:Graph[]; workflows:Workflow[]; runs:Run[] };
const width=204, height=72;
const uid = () => 'flow-' + crypto.randomUUID().slice(0,12);
function blank():Graph {
  return {id:uid(),name:'New workflow',nodes:[{id:'start',kind:'trigger',label:'Manual start',x:32,y:32,config:{}}],edges:[]};
}
function branch(step:Step, when:Edge['when']) {
  return step.kind==='condition' ? {when} : {};
}

function Canvas({graph, selected, select, move, busy}:{
  graph:Graph; selected:string; select:(id:string)=>void; move:(id:string,x:number,y:number)=>void; busy:boolean;
}) {
  const drag=useRef<{id:string;x:number;y:number}|null>(null);
  const lookup=new Map(graph.nodes.map(n=>[n.id,n]));
  return <div className="st-canvas" aria-label="Workflow canvas">
    <div className="st-world" style={{width:Math.max(300,...graph.nodes.map(n=>n.x+width+48)),height:Math.max(320,...graph.nodes.map(n=>n.y+height+50))}}>
      <svg className="st-wires" aria-hidden>
        <defs><marker id="st-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
          <path d="M0 0 L10 5 L0 10Z" fill="context-stroke" />
        </marker></defs>
        {graph.edges.map(({source,target,when})=>{
          const a=lookup.get(source)!,b=lookup.get(target)!;
          const vertical=Math.abs(b.y-a.y)>Math.abs(b.x-a.x)*.55;
          const side=vertical?Math.sign(b.y-a.y):Math.sign(b.x-a.x);
          const dx=vertical?0:side*width/2,dy=vertical?side*height/2:0;
          const x=a.x+width/2+dx,y=a.y+height/2+dy,u=b.x+width/2-dx,v=b.y+height/2-dy;
          const bendX=vertical?0:(u-x)/2,bendY=vertical?(v-y)/2:0;
          const color=when==='true'?'ok-ink':when==='false'?'warn-ink':selected===source||selected===target?'info':'fg-subtle';
          return <g key={[source,target,when].join('/')}>
            <path d={`M${x} ${y} C${x+bendX} ${y+bendY} ${u-bendX} ${v-bendY} ${u} ${v}`} fill="none" stroke={`rgb(var(--${color}))`} strokeWidth="2" markerEnd="url(#st-arrow)"/>
            {when&&<text textAnchor="middle" x={(x+u)/2} y={(y+v)/2+4} fontSize={12} fontWeight={700} stroke="rgb(var(--surface))" strokeWidth={5} paintOrder="stroke" fill={`rgb(var(--${color}))`}>{when}</text>}
          </g>;
        })}
      </svg>
      {graph.nodes.map(n=>{
        const Icon=kinds[n.kind].icon;
        return <button key={n.id} type="button" className="st-node" title={n.label} style={{left:n.x,top:n.y,width,height}}
          aria-pressed={selected===n.id} disabled={busy} onClick={()=>select(n.id)}
          onPointerDown={e=>{
            if(e.button!==0)return;
            e.currentTarget.setPointerCapture(e.pointerId);
            select(n.id);drag.current={id:n.id,x:e.clientX-n.x,y:e.clientY-n.y};
          }}
          onLostPointerCapture={()=>{drag.current=null}}
          onPointerMove={e=>{
            const d=drag.current;
            if(d?.id===n.id&&e.currentTarget.hasPointerCapture(e.pointerId))move(n.id,e.clientX-d.x,e.clientY-d.y);
          }}
          onKeyDown={e=>{
            if(!e.key.startsWith('Arrow'))return;
            e.preventDefault();select(n.id);
            move(n.id,n.x+(e.key==='ArrowLeft'?-16:e.key==='ArrowRight'?16:0),n.y+(e.key==='ArrowUp'?-16:e.key==='ArrowDown'?16:0));
          }}>
          <span className="st-icon" data-kind={n.kind}><Icon size={18}/></span>
          <span style={{minWidth:0}}><small>{kinds[n.kind].name}</small><b>{n.label}</b></span>
        </button>;
      })}
    </div>
  </div>;
}

export default function Studio() {
  const { setDirty }=useAdmin();
  const [snapshot,setSnapshot]=useState<Snapshot>();
  const [graph,setGraph]=useState<Graph>();
  const [expected,setExpected]=useState(0);
  const [selected,select]=useState('');
  const [edited,setEdited]=useState(false);
  const [catalog,setCatalog]=useState<Catalog>();
  const [kind,setKind]=useState<Kind>('services');
  const [when,setWhen]=useState<Edge['when']>('true');
  const [goal,setGoal]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [inputs,setInputs]=useState<Record<string,string>>({});
  const [preview,setPreview]=useState<{version:number;graph:Graph}>();
  const [receipt,setReceipt]=useState<string>();
  const pending=useRef(false);

  function open(g:Graph,version=0) {
    setGraph(g);setExpected(version);select(g.nodes[0].id);setWhen('true');
    setEdited(false);setInputs({});setReceipt(undefined);setPreview(undefined);
  }
  function replaceOK() {return !edited||window.confirm('Discard the unpublished changes in this editor?');}
  async function work(fn:()=>Promise<void>) {
    if(pending.current)return;
    pending.current=true;setBusy(true);setError('');setNotice('');
    try { await fn(); }
    catch(e){setError((e as Error).message);}
    finally{setBusy(false);pending.current=false;}
  }
  function reload() {
    if(!replaceOK())return;
    void work(async()=>{
      const data=await api<Snapshot>('/api/studio');
      setSnapshot(data);
      const current=data.workflows.find(w=>w.id===graph?.id)||data.workflows[0];
      if(current)open(current.graph,current.version);
      else open(data.templates.length?{...data.templates[0],id:uid()}:blank());
    });
  }
  useEffect(()=>{reload();},[]);
  useEffect(()=>{
    let active=true;
    const refresh=()=>api<Catalog>('/api/studio/n8n/catalog')
      .then(data=>{if(active)setCatalog(data);})
      .catch(()=>{if(active)setCatalog(undefined);});
    void refresh();
    const timer=setInterval(refresh,60000);
    return ()=>{active=false;clearInterval(timer);};
  },[]);
  useEffect(()=>{setDirty(edited);return ()=>setDirty(false);},[edited,setDirty]);

  if(!graph||!snapshot)return <div className="studio st-block"><div role={error?'alert':'status'}>{error||'Loading workflows…'}</div>
    {error&&<button className="btn" onClick={reload}>Retry</button>}</div>;
  const flow=graph, node=flow.nodes.find(n=>n.id===selected)!;
  const triageFlow=snapshot.workflows.find(w=>w.id==='n8n-health');
  const triageTemplate=snapshot.templates.find(t=>t.id==='n8n-health');
  const latest=snapshot.runs.find(r=>!r.simulate&&r.workflowId==='n8n-health');
  const outcome=latest?.events.find(e=>e.node==='triage'&&e.status==='completed')?.output as
    {decision:string;reason:string;durationMs:number;execution:string}|undefined;
  const approved=catalog?.workflows[0];
  const canAddHook=node.kind==='services' && !!approved;
  const unavailable=flow.nodes.some(n=>n.kind==='n8n' && (catalog?.state!=='ready' ||
    !catalog.workflows.some(w=>w.alias===n.config.alias&&w.revision===n.config.revision)));
  const active=snapshot.workflows.find(w=>w.id===flow.id);
  const run=snapshot.runs.find(r=>r.requestId===receipt&&r.workflowId===flow.id);
  // A dotted reference owned by a step is resolved on the server, never supplied by the caller.
  const externalField=(field:string)=>field && !flow.nodes.some(n=>n.id===field.slice(0,field.lastIndexOf('.')) && field.includes('.'));
  const fields=Array.from(new Set(flow.nodes.filter(n=>n.kind==='condition').map(n=>String(n.config.field||'')).filter(externalField)));
  function change(patch:Partial<Graph>){
    setGraph({...flow,...patch});setEdited(true);setNotice('');setError('');setPreview(undefined);setReceipt(undefined);
  }
  function update(patch:Partial<Step>,id=selected){
    change({nodes:flow.nodes.map(n=>n.id===id?{...n,...patch}:n)});
  }
  function connect(target:string,nodes=flow.nodes){
    change({nodes,edges:[...flow.edges,{source:selected,target,...branch(node,when)}]});
  }
  function add(){
    const id='n'+crypto.randomUUID().slice(0,8);
    const x=node.x+(node.kind==='condition'&&when==='false'?264:0);
    let y=node.y+128;
    while(flow.nodes.some(n=>Math.abs(n.x-x)<width&&Math.abs(n.y-y)<height))y+=128;
    const next:Step={id,kind,label:kinds[kind].name,x,y,config:{}};
    if(kind==='n8n'){
      if(!canAddHook||!approved)return;
      next.config={alias:approved.alias,revision:approved.revision};
      setKind('services');
    }
    connect(id,[...flow.nodes,next]);select(id);
    requestAnimationFrame(()=>document.querySelector('.studio .st-node[aria-pressed=true]')?.scrollIntoView({block:'nearest',inline:'nearest'}));
  }
  function remove(){
    const nodes=flow.nodes.filter(n=>n.id!==selected);
    change({nodes,edges:flow.edges.filter(e=>e.source!==selected&&e.target!==selected)});
    select(nodes[0].id);
  }
  const post=(body:unknown)=>api<Snapshot>('/api/studio',{method:'POST',body});
  function publish(version?:number) {
    if(!window.confirm(version?`Restore version ${version} as a new published revision?`:`Publish “${flow.name}” with ${flow.nodes.length} steps?`))return;
    void work(async()=>{
      const data=await post(version?{action:'rollback',id:flow.id,version,expected}:{action:'publish',graph:flow,expected});
      const saved=data.workflows.find(w=>w.id===flow.id)!;
      setSnapshot(data);open(saved.graph,saved.version);setNotice('Published version '+saved.version);
    });
  }
  function execute(action:'simulate'|'run') {
    if(action==='run'&&!window.confirm(`Run published version ${expected}? Configured models may receive prompts and use quota.`))return;
    void work(async()=>{
      const requestId=crypto.randomUUID();
      const data=await post({action,graph:flow,...(action==='run'?{expected}:{}),inputs:Object.fromEntries(fields.map(f=>[f,inputs[f]||''])),requestId});
      setSnapshot(data);setReceipt(requestId);
      setNotice(action==='run'?'Run submitted. Check Runs & approvals for updates.':'Simulation submitted. Review its events below.');
    });
  }
  // An ancestor cannot be a successor in an acyclic workflow.
  const ancestors=new Set([selected]);
  for(const target of ancestors) {
    for(const edge of flow.edges) if(edge.target===target) ancestors.add(edge.source);
  }
  const links=flow.edges.filter(e=>e.source===selected);
  return <div className="studio">
    <fieldset disabled={busy} className="st-block" style={{padding:0,margin:0,border:0}}>
      {catalog&&triageTemplate&&<section className="st-card st-block" aria-label="n8n service triage">
        <div className="btn-row st-between">
          <div className="btn-row"><GitBranch size={18}/><h3>n8n · Service triage</h3>
            <span role="status">{catalog.state==='ready'?'Connected':catalog.state==='offline'?'Offline':'Disabled'}</span>
          </div>
          <button className="btn small" onClick={()=>{
            if(!replaceOK())return;
            open(triageFlow?.graph??triageTemplate,triageFlow?.version);
            setError('');setNotice('Check the service counts with Simulate or run the published workflow.');
          }}>Open service triage</button>
        </div>
        <small>Read-only · Checks for failed or unknown services without calling an AI model.</small>
        {latest&&<div>Last run · {latest.status==='completed'&&outcome?
          <strong>{outcome.decision==='clear'?'All clear':'Review needed'} · {outcome.reason} · {outcome.durationMs} ms · Execution #{outcome.execution}</strong>
          :latest.status}</div>}
        {catalog.pilot&&<small>Shadow pilot · {catalog.pilot.verified} of {catalog.pilot.total} checks matched · Last sample {new Date(catalog.pilot.lastAt*1000).toLocaleString()}</small>}
      </section>}
      <div className="btn-row st-between">
        <div className="btn-row">
          <select aria-label="Open workflow or template" value="" onChange={e=>{
            const value=e.target.value;if(!value||!replaceOK())return;
            setNotice('');setError('');
            if(value==='blank')open(blank());
            else if(value.startsWith('t/'))open({...snapshot.templates[Number(value.slice(2))],id:uid()});
            else {const w=snapshot.workflows[Number(value.slice(2))];open(w.graph,w.version);}
          }}>
            <option value="">Workflows & templates</option><option value="blank">New blank workflow</option>
            <optgroup label="Published">{snapshot.workflows.map((w,i)=><option key={w.id} value={'w/'+i}>{w.name} · v{w.version}</option>)}</optgroup>
            <optgroup label="Templates">{snapshot.templates.map((g,i)=><option key={i} value={'t/'+i}>{g.name}</option>)}</optgroup>
          </select>
          <button className="btn" onClick={reload}>Reload</button>
          <button className="btn" onClick={()=>{if(replaceOK()){open({...flow,id:uid(),name:(flow.name+' copy').slice(0,160)});setEdited(true);setNotice('Independent draft. Existing schedules and webhooks stay on the original.')}}}>Duplicate</button>
          <small>{expected?'Version '+expected:'New draft'}{edited?' · Unpublished changes':''}</small>
        </div>
        <div className="btn-row">
          <button className="btn" onClick={()=>execute('simulate')}>Simulate</button>
          <button className="btn" disabled={!!expected&&!edited} onClick={()=>publish()}><Save size={15}/>Publish</button>
          {unavailable&&<small role="status">n8n unavailable for this version. Local simulation is available.</small>}
          <button className="btn primary" disabled={!expected||edited||unavailable} onClick={()=>execute('run')}><Play size={15}/>Run version {expected||''}</button>
        </div>
      </div>
      <div className="btn-row">
        <input type="text" style={{flex:'1 1 300px'}} maxLength={1200} placeholder="Describe a workflow, e.g. check services and ask for approval" aria-label="Workflow goal" value={goal} onChange={e=>setGoal(e.target.value)}/>
        <button className="btn" disabled={!goal.trim()} onClick={()=>{
          if(!replaceOK())return;
          void work(async()=>{
            const result=await api<{graph:Graph}>('/api/studio',{method:'POST',body:{action:'draft',goal}});
            open({...result.graph,id:uid()});setEdited(true);setNotice('Draft ready. Check the steps and connections before publishing.');
          });
        }}>Create draft</button>
        <button className="btn" disabled={!goal.trim()} onClick={()=>{
          if(!replaceOK()||!confirm('Send this goal to a configured model to propose read-only steps? This uses provider quota.'))return;
          void work(async()=>{
            const result=await api<{graph:Graph}>('/api/studio',{method:'POST',body:{action:'model-draft',goal}});
            open({...result.graph,id:uid()});setEdited(true);setNotice('AI proposal ready. Check the steps and simulate before publishing.');
          });
        }}>Draft with AI</button>
      </div>
      {error&&<div role="alert">{error}</div>}
      {(notice||busy)&&<div role="status">{busy?'Working…':notice}</div>}
      <div className="st-columns">
        <div className="st-card st-block">
          <label>Workflow name<input type="text" maxLength={160} value={flow.name} onChange={e=>change({name:e.target.value})}/></label>
          <div className="btn-row st-between"><h3>{flow.nodes.length} steps · {flow.edges.length} links</h3><small><Grip size={14}/> Drag or use arrow keys to move steps</small></div>
          <Canvas graph={flow} selected={selected} select={select} busy={busy} move={(id,x,y)=>update({x:Math.max(0,Math.round(x)),y:Math.max(0,Math.round(y))},id)}/>
          {fields.map(f=><label key={f}>Input · {f}<input type="text" value={typeof inputs[f]==='string'?inputs[f]:''} onChange={e=>setInputs({...inputs,[f]:e.target.value})}/></label>)}
          <small>{flow.nodes.filter(n=>n.kind==='ai').length} AI steps · up to {flow.nodes.filter(n=>n.kind==='ai').length*3} provider attempts per run. Simulation uses none. Draft edits live in this tab until published. Simulate before running. Keep credentials out of prompts and inputs.</small>
        </div>
        <div className="st-card st-block">
          <div className="btn-row st-between"><h3>{kinds[node.kind].name}</h3>
            {node.kind!=='trigger'&&<button className="btn small danger" onClick={remove}><Trash2 size={14}/>Delete step</button>}
          </div>
          <small>Step ID · <code>{node.id}</code></small>
          <label>Step label<input type="text" maxLength={160} value={node.label} onChange={e=>update({label:e.target.value})}/></label>
          {node.kind==='n8n'&&<>
            <label>Approved workflow<select value={String(node.config.alias)} onChange={e=>{
              const item=catalog?.workflows.find(w=>w.alias===e.target.value);
              if(item)update({config:{alias:item.alias,revision:item.revision}});
            }}>
              {catalog?.workflows.map(w=><option key={w.alias} value={w.alias}>{w.label} · {w.revision}</option>)}
            </select></label>
            <small role="status">n8n {catalog?.state??'unavailable'} · {node.config.revision}
              {catalog&&' · checked '+new Date(catalog.checkedAt).toLocaleTimeString()}</small>
            <small>Reads only down and unknown counts from Service health. Simulate to preview locally. Branch on {node.id}.decision using clear or review.</small>
          </>}
          {Object.entries(kinds[node.kind].fields).map(([key,label]:[string,string])=>{
            const props={value:node.config[key]??'',onChange:(e:{target:{value:string}})=>update({config:{...node.config,[key]:e.target.value}})};
            return <label key={key}>{label}{['prompt','message','query'].includes(key)?<textarea rows={3} {...props}/>:<input type="text" {...props}/>}</label>;
          })}
          {node.kind==='condition'&&<small>Enter a named input, or a previous step ID and field such as health.down. Comparisons match exact text.</small>}
          {['services','agents','schedules','whatsapp','alerts','brain','ai'].includes(node.kind)&&<label>Timeout in seconds
            <select value={node.config.timeout??60} onChange={e=>update({config:{...node.config,timeout:Number(e.target.value)}})}>
              {Array.from(new Set([5,10,15,30,60,90,120,Number(node.config.timeout??60)])).sort((a,b)=>a-b).map(n=><option key={n}>{n}</option>)}
            </select>
          </label>}
          {node.kind==='ai'&&<small>Tool-free analysis uses the prompt and upstream counts. Provider calls can consume quota.</small>}
          {node.kind==='output'&&<small>Saved in the local run record. No message is sent.</small>}
          {node.kind==='approval'&&<small>Live runs wait for a decision in <a href="#studio/activity">Activity</a>.</small>}
          {['services','agents','schedules','whatsapp','alerts','brain'].includes(node.kind)&&<label>Additional attempts<select value={node.config.retry??0} onChange={e=>update({config:{...node.config,retry:Number(e.target.value)}})}>{[0,1,2].map(n=><option key={n}>{n}</option>)}</select></label>}
          <h3>Next steps</h3>
          {!links.length&&<small>This path ends here.</small>}
          {links.map((edge,i)=><div className="btn-row st-between" key={i}>
            <span>{edge.when&&edge.when+' → '}{flow.nodes.find(n=>n.id===edge.target)?.label}</span>
            <button className="btn small" onClick={()=>change({edges:flow.edges.filter(e=>e!==edge)})}>Unlink</button>
          </div>)}
          {node.kind==='condition'&&<label>Branch to connect<select value={when} onChange={e=>setWhen(e.target.value as Edge['when'])}><option>true</option><option>false</option></select></label>}
          <label>New step<select value={kind} onChange={e=>setKind(e.target.value as Kind)}>
            {Object.entries(kinds).filter(([k])=>k!=='trigger').map(([k,v])=><option key={k} value={k}>{v.name}</option>)}
          </select></label>
          {kind==='n8n'&&!canAddHook&&<small role="status">{approved?'Select a Service health step first.':'Workflow catalog unavailable.'}</small>}
          <button className="btn" disabled={flow.nodes.length>=32||(kind==='n8n'&&!canAddHook)} onClick={add}><Plus size={14}/>Add connected step</button>
          <select aria-label="Connect existing step" value="" onChange={e=>{if(e.target.value)connect(e.target.value)}}>
            <option value="">Connect existing step…</option>
            {flow.nodes.filter(n=>!ancestors.has(n.id)&&n.kind!=='trigger'&&!links.some(e=>e.target===n.id)).map(n=><option key={n.id} value={n.id}>{n.label} · {n.id}</option>)}
          </select>
        </div>
      </div>
      {run&&<section className="st-card st-block">
        <div className="btn-row st-between"><h3>{run.simulate?'Simulation':'Execution'} · {run.status}</h3><a href="#studio/activity">Activity and approvals →</a></div>
        <small>{run.id} · Snapshot at submission</small>
        {run.events.map((e,i)=><div className="st-event" key={i}>
          <strong>{run.graph.nodes.find(n=>n.id===e.node)?.label||e.node}</strong> · {e.status}
          {e.output!=null&&<pre>{JSON.stringify(e.output,null,2)}</pre>}
        </div>)}
      </section>}
      {active&&<div className="st-card st-block">
        <div className="btn-row"><h3>Published versions</h3>
          {active.versions.map(version=><button className="btn small" key={version} onClick={()=>work(async()=>{
            const data=await api<{graph:Graph}>(`/api/studio/version?id=${encodeURIComponent(flow.id)}&version=${version}`);
            setPreview({version,graph:data.graph});
          })}>View v{version}</button>)}
        </div>
        {preview&&<div><pre>{JSON.stringify(preview.graph,null,2)}</pre>
          <button className="btn" disabled={edited||preview.version===expected} onClick={()=>publish(preview.version)}>Restore v{preview.version}</button></div>}
      </div>}
    </fieldset>
  </div>;
}
