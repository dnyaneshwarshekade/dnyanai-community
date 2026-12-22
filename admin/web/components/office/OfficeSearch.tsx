'use client';
import {useEffect,useId,useMemo,useRef,useState} from 'react';
import {Search} from 'lucide-react';
import type {Projection} from '@/lib/office';
import {scopedRows,visibleRows,type TableKind,type TableRow} from '@/lib/officeTables';
import type {Context} from './display';

type Props={
  p:Projection; pick:Context['pick']; scope:string; hideIdle:boolean;
  results:(kind:TableKind,query:string)=>void; clear?:()=>void; history?:()=>void;
};
const kinds=['tasks','agents','teams'] as const;
function label(kind:TableKind,row:TableRow):[unknown,unknown[]]{
  const c=row.cells;
  if(kind==='agents')return [c.Agent,[c['Task ID'],c['T3 thread']||c['Current operation']]];
  if(kind==='teams')return [c.Department,[c['Assigned tasks']+' assigned tasks']];
  return [c.Task,[c['Task ID'],c.Source,c.Status]];
}
export default function OfficeSearch({p,pick,scope,hideIdle,results,clear,history}:Props){
  const [query,setQuery]=useState(''),[open,toggle]=useState(false),[index,setIndex]=useState(0);
  const input=useRef<HTMLInputElement>(null);
  const id=useId(), q=query.trim();
  const groups=useMemo(()=>!q||!open?[]:kinds.map(kind=>({
    kind,rows:visibleRows(scopedRows(kind,p,hideIdle),q,'',false)
  })),[p,q,open,hideIdle]);
  const hits=groups.flatMap(({kind,rows})=>rows.slice(0,6).map(row=>{
    const [title,notes]=label(kind,row);
    return {row,title:String(title),note:notes.filter(Boolean).join(' · ')};
  }));
  const total=groups.reduce((sum,g)=>sum+g.rows.length,0);
  const active=Math.min(index,hits.length-1);
  const expanded=open&&!!q;
  useEffect(()=>{
    if(expanded && active>0)document.getElementById(id+'-'+active)?.scrollIntoView({block:'nearest'});
  },[expanded,active,id]);
  const close=()=>{toggle(false);setQuery('');setIndex(0)};
  const choose=(row:TableRow)=>{pick(row.select);close()};
  const broaden=(action:()=>void)=>{action();setIndex(0);input.current?.focus()};
  return <div className="of-search of-global-search" onBlur={e=>{
    if(!e.currentTarget.contains(e.relatedTarget as Node))toggle(false);
  }} onKeyDown={e=>{
    if(e.key==='Escape'&&expanded){e.stopPropagation();e.preventDefault();input.current?.focus();toggle(false)}
  }}>
    <Search size={15}/>
    <input type="search" role="combobox" aria-autocomplete="list" aria-expanded={expanded}
      ref={input} aria-label="Search tasks, teams, agents and threads" placeholder="Search tasks, teams, agents…"
      aria-controls={expanded?id:undefined} aria-activedescendant={expanded&&active>=0?id+'-'+active:undefined}
      value={query} onChange={e=>{setQuery(e.target.value);setIndex(0);toggle(true)}} onFocus={()=>toggle(true)}
      onKeyDown={e=>{
        if(e.key==='Enter'&&hits[active]){e.preventDefault();choose(hits[active].row)}
        if(e.key==='ArrowDown'||e.key==='ArrowUp'){
          e.preventDefault();toggle(true);setIndex(Math.max(0,Math.min(hits.length-1,active+(e.key==='ArrowDown'?1:-1))));
        }
      }}/>
    {expanded && <div className="of-pop of-matches">
      <div className="of-search-actions">
        <small role="status">{total} matches · {scope}{clear?' · filtered':''}{total>hits.length?' · showing '+hits.length:''}</small>
        <div className="of-line">{groups.map(({kind,rows})=>
          <button key={kind} disabled={!rows.length} onClick={()=>{results(kind,q);close()}}>View all {kind} ({rows.length})</button>)}</div>
        <div className="of-line">
          {clear&&<button onClick={()=>broaden(clear)}>Clear filters</button>}
          {history&&<button onClick={()=>broaden(history)}>Search all retained history</button>}
        </div>
      </div>
      <div id={id} role="listbox" aria-label="Matching tasks, agents and teams">
        {hits.map(({row,title,note},i)=>
          <button role="option" tabIndex={-1} aria-selected={i===active} id={id+'-'+i}
            key={row.id} className="of-item" data-focus={i===active} onClick={()=>choose(row)}>
            <span><strong>{title}</strong><small>{note}</small></span></button>)}
      </div>
    </div>}
  </div>
}
