'use client';
import { useState,useMemo,useLayoutEffect,useRef,type MutableRefObject } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronLeft, ChevronRight, Download, ExternalLink, Search } from 'lucide-react';
import { api } from '@/lib/api';
import { readableError } from '@/lib/officeFeed';
import { exportRows, initialTable, queues, scopedRows, timeColumn, visibleRows, type Queue, type TableKind, type TableState } from '@/lib/officeTables';
import type { OfficeStatus } from '@/lib/officeMap';
import { type Context, Status, duration, count, money, when, Progress, NoData, threadHref } from './display';

function renderCell(name:string,value:string|number|null,link?:string){
  if(value==null)return <span className="of-muted">—</span>;
  const href=threadHref(link);
  if(href)return <a className="of-cell-link" href={href} rel="noreferrer noopener" target="_blank"
    title="Open this T3 thread in a new tab" onClick={e=>e.stopPropagation()}>{value}<ExternalLink size={11}/></a>;
  if(name==='Status')return <Status value={value as OfficeStatus}/>;
  if(typeof value==='number'){
    if(timeColumn(name))return when(value);
    if(name.endsWith('(ms)'))return duration(value);
    if(name.endsWith('(USD)'))return money(value);
    if(name.endsWith('(%)'))return <Progress value={value}/>;
    return count(value);
  }
  return value;
}

export type TablePosition={left:number;top:number;focus:boolean};
type Props={
  c:Context;hideIdle:boolean;kind:TableKind;change:(k:TableKind)=>void;
  state:TableState;patch:(update:Partial<TableState>)=>void;position:MutableRefObject<TablePosition>;
};
export default function OfficeTable({c,kind,change,hideIdle,state,patch,position}:Props){
  const {search,sort,desc,page,size,wide,queue}=state;
  const [error,setError]=useState(''),[busy,setBusy]=useState(false);
  const scroll=useRef<HTMLDivElement>(null);
  const base=useMemo(()=>scopedRows(kind,c.p,hideIdle,queue),[c.p,kind,hideIdle,queue]);
  const rows=useMemo(()=>visibleRows(base,search,sort,desc),[base,search,sort,desc]);
  useLayoutEffect(()=>{
    const el=scroll.current;
    if(!el)return;
    const {top,left,focus}=position.current;
    el.scrollTop=top;el.scrollLeft=left;
    if(focus){
      position.current.focus=false;
      const current=el.querySelector<HTMLButtonElement>('tr[data-current=true] .of-first');
      (current||el).focus({preventScroll:true});
    }
  },[position]);
  function reset(update:Partial<TableState>){
    position.current={top:0,left:0,focus:false};
    if(scroll.current){scroll.current.scrollTop=0;scroll.current.scrollLeft=0}
    patch({page:0,...update});
  }
  const pages=Math.max(1,Math.ceil(rows.length/size)),current=Math.min(page,pages-1);
  const columns=Object.keys(base[0]?.cells||{});
  const download=async(format:'csv'|'json')=>{
    setError('');setBusy(true);
    try {
      if(!c.demo){
        const reply=await api('/api/teams/export',{method:'POST',body:{table:kind,format,rows:rows.length}});
        if(!reply.ok)throw Error('Export was not authorized.');
      }
      const blob=new Blob([exportRows(rows,format,c.demo)],{type:format==='csv'?'text/csv;charset=utf-8':'application/json'});
      const url=URL.createObjectURL(blob);
      const a=document.createElement('a');
      a.href=url;a.download=(c.demo?'simulated-':'')+'dnyanai-'+kind+'-'+new Date(c.p.clock).toISOString().slice(0,10)+'.'+format;
      document.body.appendChild(a);a.click();a.remove();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    }catch(reason){setError(readableError(reason))}finally{setBusy(false)}
  };
  return <div className={'of-table-panel'+(wide?' of-wide-table':'')}>
    <div className="of-tools">
      <div className="of-switch" role="group" aria-label="Table type">
        {(['tasks','teams','agents'] as const).map(k=><button key={k} aria-pressed={k===kind} onClick={()=>{change(k);reset({...initialTable,size,wide})}}>{k[0].toUpperCase()+k.slice(1)}</button>)}
      </div>
      {kind==='tasks' && <select aria-label="Investigation queue" value={queue} onChange={e=>reset({queue:e.target.value as Queue})}>
        <option value="">All tasks</option>
        {Object.entries(queues).map(([id,name])=><option key={id} value={id}>{name}</option>)}
      </select>}
      <label className="of-search"><Search size={15}/><input type="search" value={search} onChange={e=>{reset({search:e.target.value})}} placeholder="Filter rows…" aria-label="Filter rows"/></label>
      <div className="of-spacer"/>
      <button className="of-mobile-menu" aria-pressed={wide} onClick={()=>patch({wide:!wide})}>{wide?'Compact':'Columns'}</button>
      {(['csv','json'] as const).map(f=><button key={f} onClick={()=>download(f)} disabled={busy||!rows.length} title={'Export all '+rows.length+' filtered rows'}><Download size={14}/>{f.toUpperCase()}</button>)}
    </div>
    {error && <p role="alert" className="of-warning">{error}</p>}
    {rows.length?<div className="of-scroll-table" ref={scroll} onScroll={e=>{
      position.current.left=e.currentTarget.scrollLeft;position.current.top=e.currentTarget.scrollTop;
    }} tabIndex={0} aria-label="Scrollable results"><table>
      <caption className="of-sr">{kind} · {rows.length} records · Select a row to inspect</caption>
      <thead><tr>{columns.map(k=><th key={k} scope="col" aria-sort={sort===k?desc?'descending':'ascending':'none'}>
        <button onClick={()=>{reset({desc:sort===k?!desc:false,sort:k})}}>{k} {sort!==k?<ArrowUpDown size={12}/>:desc?<ArrowDown size={12}/>:<ArrowUp size={12}/>}</button>
      </th>)}</tr></thead>
      <tbody>{rows.slice(current*size,(current+1)*size).map(r=><tr key={r.id}
        data-current={Object.entries(r.select).every(([key,value])=>c.sel[key]===value)} onClick={()=>c.pick(r.select)}>
        {columns.map((k,i)=><td key={k} title={r.links?.[k]||String(r.cells[k]??'Unavailable')}>{i===0?
          <button className="of-first" onClick={ev=>{ev.stopPropagation();c.pick(r.select)}}>{renderCell(k,r.cells[k])}</button>:renderCell(k,r.cells[k],r.links?.[k])}</td>)}
      </tr>)}</tbody></table></div>:<NoData>No matching {kind}. Check filters or choose a wider time range.</NoData>}
    <footer className="of-tools"><span>{rows.length?current*size+1:0}–{Math.min((current+1)*size,rows.length)} of {count(rows.length)}</span>
      {kind==='agents' && <span>{new Set(rows.map(r=>r.select.agent)).size} unique agents · rows per task</span>}
      <span className="of-muted">— unavailable · Times local · USD estimated</span>
      <div className="of-spacer"/>
      <select aria-label="Rows per page" value={size} onChange={e=>{reset({size:+e.target.value})}}>{[10,20,50,100].map(v=><option key={v} value={v}>{v} rows</option>)}</select>
      <button aria-label="Previous page" disabled={current===0} onClick={()=>reset({page:current-1})}><ChevronLeft size={15}/></button>
      <span>{current+1} / {pages}</span>
      <button aria-label="Next page" disabled={current===pages-1} onClick={()=>reset({page:current+1})}><ChevronRight size={15}/></button>
    </footer>
  </div>
}

