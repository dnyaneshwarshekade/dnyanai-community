'use client';
import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ArrowRightLeft, CheckCircle2, Pause, Play, SkipBack, SkipForward, X } from 'lucide-react';
import { commandWarning, type Department, type Observation, type Projection, type Selection, projectOffice, distinct, active, tokens, total } from '@/lib/office';
import { count, fullDate, when } from './display';

import {type Recording, replayFrame} from '@/lib/officeReplay';

function stats(p:Projection){
  return {
    'Teams':p.departments.filter(d=>d.taskIds.length).length,
    'Agents':distinct(p.employees.map(a=>a.id)).length,
    'Activities':p.operations.filter(e=>!['run','usage'].includes(e.kind)).length,
    'Open':p.tasks.filter(t=>active(t.status)).length,
    'Links':p.edges.length,
    'Warnings':p.operations.filter(commandWarning).length,
    'Errors':p.operations.filter(e=>e.status==='failed').length,
    'Tokens':total(p.tasks.map(tokens)),
  };
}
export default function Replay({r,p,seek,exit}:{r:Recording;p:Projection;seek:(index:number)=>void;exit:()=>void}){
  const [playing,play]=useState(false),[speed,setSpeed]=useState(1),[baseline,capture]=useState<number|null>(null);
  const last=r.events.length-1;
  const current=r.events[r.index];
  useEffect(()=>{
    if(!playing)return;
    if(r.index>=last){play(false);return}
    const id=setTimeout(()=>seek(r.index+1),1000/speed);
    return ()=>clearTimeout(id);
  },[playing,r.index,last,speed,seek]);
  const before=useMemo(()=>baseline==null || baseline>r.index?null:
    stats(projectOffice(replayFrame(r,baseline),r.departments,r.events[baseline].at)),[baseline,r.events,r.departments,r.index]);
  const now=stats(p);
  const jump=(n:number)=>{play(false);seek(Math.max(0,Math.min(last,n)));if(baseline!=null && n<baseline)capture(null)};
  const targets=[
    {label:'error',icon:AlertTriangle,match:(e:Observation)=>commandWarning(e)||e.status==='failed'||e.kind==='error'},
    {label:'delegation',icon:ArrowRightLeft,match:(e:Observation)=>e.event==='delegation'||e.event==='handoff'},
    {label:'completion',icon:CheckCircle2,match:(e:Observation)=>e.kind==='run'&&e.root!==false&&e.status==='completed'},
  ];
  return <div className="of-replay" aria-label="Historical replay">
    <div className="of-line"><span className="of-rec">Replay</span>
      <strong>{when(current.at)}</strong><span className="of-truncate">{current.summary}{commandWarning(current)?' · warning, exit '+current.exitCode:''}</span>
      <div className="of-spacer"/><small>{r.index+1} / {last+1} events</small>
      <button onClick={exit} aria-label="Exit replay" title="Return to the current window"><X size={15}/> Exit</button>
    </div>
    <div className="of-line">
      <button onClick={()=>jump(r.index-1)} aria-label="Previous event" disabled={!r.index}><SkipBack size={14}/></button>
      <button className="of-primary" onClick={()=>{if(r.index>=last)jump(0);play(!playing)}} aria-label={playing?'Pause replay':'Play replay'}>{playing?<Pause size={15}/>:<Play size={15}/>}</button>
      <button onClick={()=>jump(r.index+1)} aria-label="Next event" disabled={r.index===last}><SkipForward size={14}/></button>
      <input type="range" aria-label="Replay event" min={0} max={last} step={1} value={r.index} onChange={e=>jump(+e.target.value)} aria-valuetext={fullDate(current.at)+' · '+current.summary}/>
      <select value={speed} onChange={e=>setSpeed(+e.target.value)} title="1× plays one recorded event per second" aria-label="Replay speed">{[1,2,4,8].map(n=><option key={n} value={n}>{n}×</option>)}</select>
    </div>
    <div className="of-line of-jumps">
      {targets.map(({label,icon:Icon,match})=>{
        let index=r.events.findIndex((e,i)=>i>r.index && match(e));
        if(index===-1 && label==='completion')index=r.events.findIndex((e,i)=>i>r.index&&e.status==='completed');
        return <button key={label} onClick={()=>jump(index)} disabled={index<0} aria-label={'Jump to '+label}><Icon size={12}/>{label}</button>
      })}
      <div className="of-spacer"/>
      <button aria-pressed={baseline!=null} onClick={()=>capture(baseline==null?r.index:null)}>{baseline==null?'Compare from here':'Clear comparison'}</button>
    </div>
    {before && <div className="of-comparison"><small>Since {when(r.events[baseline].at,true)}</small>{Object.keys(now).map(k=>
      <span key={k}>{k} <b>{count(before[k])} → {count(now[k])}</b></span>)}</div>}
  </div>
}

