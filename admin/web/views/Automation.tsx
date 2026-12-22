'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { Admin, useAdmin } from '@/components/admin';
import Autopilot from './Autopilot';
import Instructions from './Instructions';
import Rules from './Rules';
import Studio from './Studio';
import Checks from './Checks';
import './automation.css';

type Graph = {name:string; nodes:{id:string;label:string;kind:string;config:Record<string,unknown>}[]};
type Run = {id:string; workflowId:string; status:string; graph:Graph; version:number; simulate:boolean; actor:string;
  startedAt:number; updatedAt:number; waitingNode:string; expires?:number; inputs:Record<string,unknown>;
  events:{node:string;status:string;at:number;output:Record<string,unknown>}[]};
type Binding = {id:string; version:number; minutes:number; webhook:boolean; due:number; outcome:string; revision:string};
type Workflow = {id:string; version:number; name:string; graph:Graph};
type Snapshot = {runs:Run[]; bindings:Binding[]; workflows:Workflow[];secret?:string};
type Submit = (body:object)=>Promise<string|undefined>;
const sections={operations:'Operations',ci:'CI & uptime',rules:'WhatsApp rules',instructions:'Instructions',builder:'Builder',activity:'Runs & approvals',triggers:'Workflow triggers'};
const current=()=>location.hash==='#studio/ci'?'ci':/^#(studio\/instructions|projects)(\/|$)/.test(location.hash)?'instructions':location.hash==='#studio/rules'?'rules':location.hash==='#studio/activity'?'activity':location.hash==='#studio/triggers'?'triggers':['#studio/builder','#studio/'].includes(location.hash)?'builder':'operations';
const stamp=(at:number)=>new Date(at).toLocaleString();

function Triggers({workflow:w,binding:b,submit,busy}:{workflow:Workflow;binding?:Binding;submit:Submit;busy:boolean}) {
  const [minutes,setMinutes]=useState(b?.minutes||0);
  const [webhook,setWebhook]=useState(!!b?.webhook);
  const [secret,setSecret]=useState('');
  const stale=b&&b.version!==w.version;
  const url=location.origin+'/api/studio/hook/'+encodeURIComponent(w.id);
  const save=async()=>{
    if(!confirm('Apply triggers to '+w.name+' v'+w.version+'? Saving revokes the previous webhook key. Automatic runs can consume model quota.'))return;
    const value=await submit({action:'bind',id:w.id,version:w.version,revision:b?.revision||'',minutes,webhook});
    if(value!==undefined)setSecret(value);
  };
  return <section className="panel panel-body sa-card">
    <div className="btn-row"><strong>{w.name} · v{w.version}</strong><small>{!b?'Manual only':stale?'Paused · version changed':'Enabled · '+b.outcome}</small></div>
    <div className="btn-row">
      <label>Schedule <select value={minutes} onChange={e=>setMinutes(Number(e.target.value))}>
        {[[0,'Off'],[15,'Every 15 minutes'],[60,'Hourly'],[360,'Every 6 hours'],[1440,'Daily']].map(([v,name])=><option key={v} value={v}>{name}</option>)}
      </select></label>
      <label><input type="checkbox" checked={webhook} onChange={e=>setWebhook(e.target.checked)}/> Webhook</label>
      <button className="btn primary" disabled={busy||(!b&&!minutes&&!webhook)} onClick={save}>Apply triggers</button>
    </div>
    {b&&b.due>0&&!stale&&<small>Next scheduled check · {stamp(b.due*1000)}</small>}
    {webhook&&<div><code>POST {url}</code><p>Use a Bearer key and JSON with a unique eventId and optional inputs object. Repeated event IDs return the same run.</p></div>}
    {secret&&<div role="status">Save this key now. It only appears here once.<pre>{secret}</pre><button className="btn" onClick={()=>setSecret('')}>Hide key</button></div>}
  </section>;
}

function Insights({runs}:{runs:Run[]}){
  const byWorkflow=new Map<string,Run[]>();
  for(const r of runs){
    const group=byWorkflow.get(r.workflowId)||[];
    group.push(r);
    byWorkflow.set(r.workflowId,group);
  }
  return <details className="panel panel-body">
    <summary>Workflow performance and recommendations</summary>
    {!runs.length&&<p>Run a published workflow to measure outcomes.</p>}
    {Array.from(byWorkflow,([key,list])=>{
      const closed=list.filter(r=>['completed','failed','rejected'].includes(r.status));
      const total=closed.reduce((n,r)=>n+r.updatedAt-r.startedAt,0);
      const finished=closed.filter(r=>r.status==='completed').length;
      const retries=list.flatMap(r=>r.events).filter(e=>e.status==='retrying').length;
      const fallbacks=list.flatMap(r=>r.events).filter(e=>Array.isArray(e.output.attempts)&&e.output.attempts.length>1).length;
      return <section key={key} className="sa-event">
        <strong>{list[0].graph.name}</strong>
        <div>{finished}/{closed.length} closed runs completed · {closed.length?(total/closed.length/1000).toFixed(1)+' s mean including approvals':'No timing yet'} · {retries} retries · {fallbacks} successful fallbacks</div>
        {closed.some(r=>r.status==='failed')&&<p>Inspect failed steps before enabling more triggers. Duplicate the workflow to trial changes offline.</p>}
        {fallbacks>0&&<p>Check primary provider capacity and the reserve before raising concurrency.</p>}
        {retries>1&&<p>Compare connector latency with step timeouts before adding attempts.</p>}
      </section>
    })}
  </details>
}

function Activity({runs,busy,submit}:{runs:Run[];busy:boolean;submit:Submit}){
  const [choice,select]=useState('');
  const [filter,setFilter]=useState('all');
  const live=runs.filter(r=>!r.simulate);
  const waiting=live.filter(r=>r.status==='waiting');
  const failed=live.filter(r=>r.status==='failed');
  const done=live.filter(r=>r.status==='completed');
  const shown=filter==='waiting'?waiting:filter==='failed'?failed:filter==='completed'?done:runs;
  const run=shown.find(r=>r.id===choice)||shown[0];
  const decide=(approved:boolean)=>{
    if(confirm((approved?'Continue ':'Reject ')+run.graph.name+' v'+run.version+'?'))
      void submit({action:'decide',runId:run.id,nodeId:run.waitingNode,approved});
  };
  return <>
    <div className="sa-summary">{[['all','Recent runs',runs.length],['waiting','Waiting',waiting.length],['completed','Completed',done.length],['failed','Failed',failed.length]].map(([key,label,value])=>
      <button type="button" key={key} aria-pressed={filter===key} onClick={()=>{setFilter(String(key));select('')}}>{label}<strong>{value}</strong></button>)}</div>
    <p className="muted small">Latest 50 runs plus open work. Status totals exclude simulations.</p>
    <Insights runs={live}/>
    {!run?<p>No matching runs. Simulate a workflow in Builder to see its timeline.</p>:<div className="sa-grid">
      <div className="sa-list">{shown.map(r=><button key={r.id} aria-pressed={r.id===run.id} onClick={()=>select(r.id)}>
        <strong>{r.graph.name}</strong><br/>{r.simulate?'Simulation':'v'+r.version} · {r.status}<br/><small>{stamp(r.startedAt)}</small></button>)}</div>
      <section className="panel panel-body sa-card">
        <h3>{run.graph.name} · {run.status}</h3>
        <small>{run.id} · {run.actor} · v{run.version} · {stamp(run.startedAt)}</small>
        <details open={run.status==='waiting'}><summary>Submitted steps and inputs</summary><pre>{JSON.stringify({graph:run.graph,inputs:run.inputs},null,2)}</pre></details>
        {run.status==='waiting'&&<div className="btn-row">
          <strong>{run.graph.nodes.find(n=>n.id===run.waitingNode)?.label}</strong>
          <span>Expires {stamp(run.expires!)}</span>
          <button className="btn primary" disabled={busy} onClick={()=>decide(true)}>Approve</button>
          <button className="btn danger" disabled={busy} onClick={()=>decide(false)}>Reject</button>
        </div>}
        {run.events.map((e,i)=><div className="sa-event" key={i}>
          <small>{new Date(e.at).toLocaleTimeString()} · {e.status}</small>
          <div>{run.graph.nodes.find(n=>n.id===e.node)?.label||e.node}</div>
          {Object.keys(e.output).length>0&&<pre>{JSON.stringify(e.output,null,2)}</pre>}
        </div>)}
      </section>
    </div>}
  </>;
}

export default function Automation(){
  const [tab,setTab]=useState(current);
  // Opened editors stay mounted so unsaved edits survive a tab switch. Each one reports its own edits.
  const [opened,setOpened]=useState<string[]>([]);
  useEffect(()=>{if(tab==='builder'||tab==='rules'||tab==='instructions')setOpened(o=>o.includes(tab)?o:[...o,tab])},[tab]);
  const admin=useAdmin();
  const {setDirty}=admin;
  const mark=useMemo(()=>{
    const edits={builder:false,rules:false,instructions:false};
    const set=(key:keyof typeof edits)=>(dirty:boolean)=>{edits[key]=dirty;setDirty(Object.values(edits).some(Boolean))};
    return {builder:set('builder'),rules:set('rules'),instructions:set('instructions')};
  },[setDirty]);
  const [data,setData]=useState<Snapshot>();
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const seq=useRef(0);
  useEffect(()=>{const sync=()=>setTab(current());window.addEventListener('hashchange',sync);return()=>window.removeEventListener('hashchange',sync)},[]);
  useEffect(()=>{
    if(tab!=='activity'&&tab!=='triggers')return;
    const load=async()=>{
      if(document.hidden)return;
      const n=++seq.current;
      try{const result=await api<Snapshot>('/api/studio');if(seq.current===n)setData(result)}
      catch(e){if(seq.current===n)setError((e as Error).message)}
    };
    void load();
    const stream=new EventSource('/api/studio/events');
    stream.onmessage=load;
    const timer=setInterval(load,30000);
    document.addEventListener('visibilitychange',load);
    return()=>{seq.current++;stream.close();clearInterval(timer);document.removeEventListener('visibilitychange',load)};
  },[tab]);
  const submit:Submit=async body=>{
    if(busy)return;
    setBusy(true);setError('');
    try{
      const {secret,...result}=await api<Snapshot>('/api/studio',{method:'POST',body});
      seq.current++;setData(result);return secret||'';
    }catch(e){setError((e as Error).message)}finally{setBusy(false)}
  };
  return <div className="studio-shell">
    <div className="seg pilot-nav" role="navigation" aria-label="Automation Studio">{Object.entries(sections).map(([id,label])=>
      <a key={id} href={id==='operations'?'#studio/scheduled':'#studio/'+id} aria-current={tab===id?'page':undefined}>{label}</a>)}</div>
    {tab==='operations'&&<Autopilot/>}
    {tab==='ci'&&<Checks/>}
    {(opened.includes('rules')||tab==='rules')&&<div hidden={tab!=='rules'}><Rules setDirty={mark.rules}/></div>}
    {(opened.includes('instructions')||tab==='instructions')&&<div hidden={tab!=='instructions'}><Instructions setDirty={mark.instructions}/></div>}
    {(opened.includes('builder')||tab==='builder')&&<div hidden={tab!=='builder'}>
      <Admin.Provider value={{...admin,setDirty:mark.builder}}><Studio/></Admin.Provider></div>}
    {(tab==='activity'||tab==='triggers')&&<>
      {error&&<p role="alert">{error}</p>}
      {!data?<p>Loading workflows…</p>:tab==='activity'?<Activity runs={data.runs} submit={submit} busy={busy}/>:<>
        <p>Publish a workflow first. Triggers are pinned to one version. Reapply after publishing changes.</p>
        {!data.workflows.length&&<p>No published workflows yet.</p>}
        {data.workflows.map(w=><Triggers key={w.id+':'+w.version} workflow={w} binding={data.bindings.find(b=>b.id===w.id)} busy={busy} submit={submit}/>)}
      </>}
    </>}
  </div>;
}
