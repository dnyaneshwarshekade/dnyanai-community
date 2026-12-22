import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import {active,compareEvents,group,latest,type Observation, type OfficePage} from './office';

export const ranges = [['live','Live · 15 min'],['1h','1 hour'],['6h','6 hours'],['24h','24 hours'],['7d','7 days'],['30d','30 days'],['all','All history'],['custom','Custom range']];
export type OfficeWindow = {window:string; helpers:boolean; start?:number; end?:number};
export const readableError=(error:unknown) => error instanceof Error ? error.message : 'Unable to load Team Office';
export function mergePage(prev:OfficePage|undefined, next:OfficePage, window:string) {
  if(prev && !next.reset && !next.events.length && prev.revision===next.revision &&
    next.windowEnd>=prev.windowEnd && !prev.events.some(e=>e.at>=prev.windowStart && e.at<next.windowStart)){
    return {...next,events:prev.events,departments:prev.departments};
  }
  const events=new Map<number,Observation>();
  if(!next.reset && prev) for(const row of prev.events)events.set(row.id,row);
  for(const row of next.events)events.set(row.id,row);
  const ordered=Array.from(events.values()).sort(compareEvents);
  const keep = new Set<string>();
  for(const [id,rows] of group(ordered,e=>e.taskId)){
    if(rows.some(e=>!e.corrects && e.at>=next.windowStart && e.at<=next.windowEnd)){
      keep.add(id);continue;
    }
    const root = latest(rows.filter(e=>e.kind==='run' && e.root!==false));
    if(window==='live' && root && active(root.status))keep.add(id);
  }
  return {...next,events:ordered.filter(e=>keep.has(e.taskId))};
}

export function feedStatus(data:OfficePage|undefined,error:string,live:boolean,replay:boolean,custom:boolean,now:number){
  if(replay)return 'Replay';
  if(data?.demo)return 'Sample';
  if(!data)return error?'Unavailable':'Loading';
  if(error || data.syncFailed)return 'Stale';
  if(custom)return 'History';
  if(!live)return 'Paused';
  if(!data.syncedAt || now-data.syncedAt>15000)return 'Stale';
  if(data.warnings?.length || Object.values(data.sources||{}).some(s=>s!=='ready'))return 'Degraded';
  return 'Live';
}

export async function page(range:OfficeWindow, since:number|undefined, signal:AbortSignal, progress:(v:string)=>void, task?:string):Promise<OfficePage|null> {
  const params=new URLSearchParams({window:range.window,helpers:range.helpers?'1':'0',limit:'5000'});
  if(range.window==='custom'){params.set('start',String(range.start)); params.set('end',String(range.end))}
  if(since!=null)params.set('since',String(since));
  const url=task?'/api/team-tasks/'+encodeURIComponent(task):'/api/teams/map';
  async function read(query:URLSearchParams):Promise<OfficePage>{
    const request=new AbortController();
    const abort=()=>request.abort();
    const timeout=setTimeout(abort,20000);
    signal.addEventListener('abort',abort,{once:true});
    try{
      if(signal.aborted)abort();
      return await api(url+'?'+query,{signal:request.signal});
    }catch(err){
      if(request.signal.aborted && !signal.aborted)throw Error('Activity request timed out.');
      throw err;
    }finally{
      clearTimeout(timeout);
      signal.removeEventListener('abort',abort);
    }
  }
  for(let attempt=0;attempt<2;attempt++){
    if(attempt){
      progress('History changed · loading a consistent snapshot…');
      params.set('consistent','1');
    }
    const data=await read(params);
    if(!data.departments || !Array.isArray(data.events)) throw Error('This server has no Team Office API.');
    if(signal.aborted) return null;
    const part=new URLSearchParams(params);
    part.set('snapshot',String(data.revision));
    part.set('end',String(data.windowEnd));
    while(data.more && !data.retry){
      part.set('after',String(data.more));
      progress('Loading history · '+data.events.length.toLocaleString()+' events…');
      const following=await read(part);
      if(signal.aborted)return null;
      data.events.push(...following.events);
      data.more=following.more;
      data.retry=following.retry;
    }
    if(!data.retry)return data;
  }
  throw Error('History is changing. Retry or narrow the time range.');
}

export function useOfficeFeed(range:OfficeWindow, live:boolean, off=false){
  const [payload,setPayload]=useState<OfficePage>();
  const [error,setError]=useState('');
  const [progress,setProgress]=useState('');
  const [nonce,refresh]=useState(0);
  const reload=useCallback(()=>refresh(v=>v+1),[]);
  const current=useRef<{key:string;data:OfficePage} | null>(null);
  const key=JSON.stringify(range);
  useEffect(()=>{
    const controller=new AbortController();
    let cancelled=false,busy=false,failures=0;
    setProgress('');
    let timer:ReturnType<typeof setTimeout>;
    const same=current.current?.key===key;
    if(!same){setPayload(undefined);setError('');current.current=null}
    const load=async()=>{
      if(cancelled || busy || document.hidden)return;
      busy=true;
      clearTimeout(timer);
      try {
        const prev=current.current?.data;
        const data=await page(range,prev?.revision,controller.signal,setProgress);
        if(cancelled || !data)return;
        const result=mergePage(prev,data,range.window);
        // A task that re-enters a rolling window needs its pre-window context.
        const oldTasks=data.events.length?new Set(prev?.events.map(e=>e.taskId)):null;
        const added = data.reset || !prev?[]:Array.from(new Set(data.events.filter(e=>!oldTasks?.has(e.taskId) && e.event!=='request').map(e=>e.taskId)));
        if (added.length){
          const full=await page(range,undefined,controller.signal,setProgress);
          if(!full || cancelled)return;
          current.current={key,data:mergePage(undefined,full,range.window)};
        }else current.current={key,data:result};
        setPayload(current.current.data);
        failures=0;
        setError('');
      }catch(reason){failures++;if(!cancelled)setError(readableError(reason))}
      finally{
        busy=false;
        if(!cancelled)setProgress('');
        if(!cancelled && live && !document.hidden && range.window!=='custom') timer=setTimeout(load,Math.min(30000,1550*2**failures));
      }
    };
    const visibility=()=>{if(document.hidden)clearTimeout(timer);else if(live || !current.current)load()};
    if(off)return ()=>{cancelled=true};
    if(live || !same || nonce>0 || !current.current)load();
    document.addEventListener('visibilitychange',visibility);
    return ()=>{cancelled=true;controller.abort();clearTimeout(timer);document.removeEventListener('visibilitychange',visibility)};
  },[key,nonce,live,off]);
  return {payload,error,reload,progress};
}

